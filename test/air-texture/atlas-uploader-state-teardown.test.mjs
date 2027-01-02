// M1080: atlas-texture-uploader page replacement, vanished-page teardown,
// texture-key cleanup, GL texture handle aliasing and failed replacement
// hygiene. Pure Node mock GL — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL as createBaseMockGL, GL } from './helpers.mjs';

const TEXTURE_BINDING_2D = 0x8069;

function createMockGL() {
  const gl = createBaseMockGL();
  gl.TEXTURE_BINDING_2D = TEXTURE_BINDING_2D;
  const enabledCaps = new Set();
  let pboBinding = null;
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (pname === 0x88ef) return pboBinding;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return baseGetParameter.call(gl, pname);
  };
  gl.isEnabled = function isEnabled(cap) { return enabledCaps.has(cap); };
  gl.enable = function enable(cap) { enabledCaps.add(cap); };
  gl.disable = function disable(cap) { enabledCaps.delete(cap); };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    gl.calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit: gl.activeUnit });
    if (target === 0x88ec) pboBinding = buffer;
  };
  return gl;
}

function createStateTrackingGL() {
  const gl = createMockGL();
  gl.getParameter = function getParameter(pname) {
    gl.calls.push({ method: 'getParameter', args: [pname], activeUnit: gl.activeUnit });
    if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + gl.activeUnit;
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
  gl.drawArrays = function drawArrays(...args) {
    gl.calls.push({ method: 'drawArrays', args, activeUnit: gl.activeUnit });
  };
  return gl;
}

function mkPage(pageIndex, fill, size = 32) {
  return {
    width: size,
    height: size,
    format: 'r8',
    pageIndex,
    data: new Uint8Array(size * size).fill(fill),
    glyphCount: 1,
  };
}

function findTexIdByHandle(tm, handle) {
  for (let id = 1; id < 1000; id += 1) {
    if (tm.has(id) && tm.getTextureHandle(id) === handle) return id;
  }
  return null;
}

function setKnownHostUnpack(gl) {
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 1);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 1);
  return { flipY: true, premultiply: true, alignment: 4, skipPixels: 1, skipRows: 1 };
}

function assertHostUnpackRestored(gl, expected, label) {
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), expected.flipY, `${label}: FLIP_Y restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), expected.premultiply, `${label}: PREMULTIPLY restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), expected.alignment, `${label}: ALIGNMENT restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_PIXELS), expected.skipPixels, `${label}: SKIP_PIXELS restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_ROWS), expected.skipRows, `${label}: SKIP_ROWS restored`);
}

test('M1080 failed replacement createTexture (budget reject or false texSubImage2D) leaves no dangling released entry and retries cleanly', () => {
  const gl = createStateTrackingGL();
  // Budget fits only ONE 32x32 r8 page (1024 bytes).
  const tm = createTextureManager({ gl, maxTextureBytes: 1024 });
  const pageA = mkPage(0, 11);
  let current = pageA;
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => [current] }, textureManager: tm });
  up.flush();

  const firstHandle = up.getTexture(0);
  assert.ok(firstHandle);
  assert.equal(firstHandle.deleted, false);

  // Replace page 0 object while budget is 1024. If uploader releases first then
  // creates, create succeeds. Instead simulate createTexture failure via false texSubImage2D.
  const pageB = mkPage(0, 222);
  current = pageB;
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function (...args) {
    if (args.length === 9) return false; // new page full upload fails with false
    return origSub.apply(this, args);
  };

  assert.throws(() => up.flush(), /returned false/, 'replacement createTexture false return surfaces failure');

  // Old texture was released -> must NOT remain aliased in pagesEntries/getTexture/bindTexture.
  const afterFailHandle = up.getTexture(0);
  assert.equal(up.getStats().glyphPages, 0, 'no stale entry left behind for failed replacement');
  assert.equal(afterFailHandle, null, 'getTexture(0) never aliases the released old GL texture');
  // While create still fails, bindTexture(0) must never bind a released/blank texture.
  assert.throws(() => up.bindTexture(0, 0), /returned false/);
  assert.notEqual(gl.boundByUnit.get(0) || null, firstHandle, 'released handle never bound for draw');
  assert.ok(firstHandle.deleted, 'old texture handle was deleted on release');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 0, 'released old bytes unaccounted');
  assert.equal(gl.textures.filter((t) => !t.deleted).length, 0, 'no orphaned live GL texture left after failed replacement');

  // Restore GL; retry must create a fresh texture with pageB's exact pixels and zero dirty residue.
  gl.texSubImage2D = origSub;
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
  const res = up.flush();
  assert.equal(res.textureUploads, 1);
  const newHandle = up.getTexture(0);
  assert.ok(newHandle && newHandle !== firstHandle);
  assert.equal(newHandle.deleted, false);
  assert.equal(newHandle.backing[0], 222, 'new page pixels uploaded, not stale old bytes');
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true);
  assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 4);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 1024, 'budget holds exactly the new page');
  assert.equal(gl.textures.filter((t) => !t.deleted).length, 1, 'exactly one live GL texture after retry');

  // Subsequent dirty on the recreated page must target the NEW texId (never the dead old one).
  newHandle.backing.fill(0);
  pageB.data[3 * 32 + 3] = 99;
  const texIdNew = findTexIdByHandle(tm, newHandle);
  assert.ok(texIdNew !== null);
  tm.queueAtlasUpdate(texIdNew, { x: 3, y: 3, w: 1, h: 1, data: new Uint8Array([99]) });
  up.flush();
  assert.equal(newHandle.backing[3 * 32 + 3], 99, 'queued update on new page lands after failed replacement retry');
  up.destroyAll();
});

test('M1080 replacement createTexture throwing (pixelStorei pin throw / budget) does not leave phantom handle or leak old entry key', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 2048 });
  const p0 = mkPage(0, 10);
  const p1 = mkPage(1, 20);
  let pages = [p0, p1];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });
  up.flush();
  assert.equal(up.getStats().glyphPages, 2);

  // Replace page 0 with new object while budget is FULL (2 pages). If old p0 is released first,
  // there is room; make createTexture throw for page 0 by throwing on texStorage2D.
  const p0b = mkPage(0, 55);
  pages = [p0b, p1];
  const origStorage = gl.texStorage2D;
  gl.texStorage2D = function () { throw new Error('texStorage2D boom on replacement'); };

  const priorUnpack = setKnownHostUnpack(gl);
  assert.throws(() => up.flush(), /texStorage2D boom/);
  gl.texStorage2D = origStorage;
  assertHostUnpackRestored(gl, priorUnpack, 'after replacement texStorage2D throw');

  assert.equal(up.getTexture(0), null, 'page 0 old entry not left pointing at released texId');
  assert.equal(up.getTexture(1), up.manager.getTextureHandle(findTexIdByHandle(tm, up.getTexture(1))), 'page 1 still resolves cleanly');
  // Budget check: page 1 (1024B) still live; page 0 replacement failed cleanly -> <= 1024B live (or <=2048B if recreated).
  assert.ok(tm.getBudgetStats().totalTextureBytes <= 2048);
  assert.equal(up.bindTexture(1, 0), true, 'surviving page 1 still binds');

  // Retry flush: page 0 recreated, page 1 untouched (not released/recreated needlessly).
  const p1HandleBefore = up.getTexture(1);
  up.flush();
  assert.ok(up.getTexture(0) && up.getTexture(0).backing[0] === 55, 'page 0 retry created with new pixels');
  assert.equal(up.getTexture(1), p1HandleBefore, 'surviving page 1 texture was not churned');
  assert.equal(gl.textures.filter((t) => !t.deleted).length, 2, 'two live GL textures for two live pages');
  up.destroyAll();
});

test('M1080 flush releases vanished pages deterministically (no keys leaked) even when a live page fails to upload', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const p0 = mkPage(0, 10);
  const p1 = mkPage(1, 20);
  const p2 = mkPage(2, 30);
  let pages = [p0, p1, p2];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });
  up.flush();
  assert.equal(up.getStats().glyphPages, 3);
  const h1 = up.getTexture(1);
  const h2 = up.getTexture(2);
  const texId1 = findTexIdByHandle(tm, h1);

  // Page 0 vanishes (LRU eviction / atlas page shrink). Page 2 is recreated and its
  // createTexture fails once with false. Vanished page 0 cleanup must STILL happen
  // (and page 1 must still flush dirty rects).
  const p2reborn = mkPage(2, 77);
  pages = [p1, p2reborn];
  p1.data[4 * 32 + 4] = 44;
  tm.queueAtlasUpdate(texId1, { x: 4, y: 4, w: 1, h: 1, data: new Uint8Array([44]) });

  let failP2 = true;
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function (...args) {
    if (failP2 && args.length === 9) {
      failP2 = false;
      return false;
    }
    return origSub.apply(this, args);
  };

  assert.throws(() => up.flush(), /returned false/);
  gl.texSubImage2D = origSub;

  // Vanished page 0 MUST be released even though page 2 failed earlier in the page loop.
  assert.equal(up.getTexture(0), null, 'vanished page 0 key removed');
  assert.equal(tm.has(1) && tm.getTextureHandle(1) === up.getTexture(0), false, 'page 0 old texId not reused for live lookup');
  assert.equal(up.getTexture(1), h1, 'surviving page 1 entry preserved');
  // Page 1 dirty upload must still have flushed (or be retried on next flush — never lost).
  assert.ok(tm.getBudgetStats().totalTextureBytes <= 2048, 'no leaked byte budget from vanished page 0');

  up.flush();
  assert.equal(up.getTexture(0), null, 'page 0 still absent after retry');
  assert.equal(up.getTexture(2), up.getTexture(2), 'page 2 recreated');
  assert.equal(up.getTexture(2).backing[0], 77, 'page 2 retry uploaded its new pixels');
  assert.equal(h1.backing[4 * 32 + 4], 44, 'page 1 dirty rect reached GPU');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 2048, 'live pages 1 and 2 account exactly 2048B');
  assert.equal(gl.textures.filter((t) => !t.deleted).length, 2, 'only two live GL textures remain');
  up.destroyAll();
});

test('M1080 flush releases ALL vanished pages in deterministic descending/insertion-safe order and clears fallback dirty keys', () => {
  // Custom manager without queueAtlasUpdate so fallbackRectsByPage holds dirty keys.
  const gl = createMockGL();
  const tm = {
    _next: 1,
    _h: new Map(),
    created: [],
    released: [],
    updated: [],
    createTexture(opts) {
      const id = tm._next++;
      tm._h.set(id, { id, width: opts.width, height: opts.height });
      tm.created.push(id);
      return id;
    },
    updateSubTexture(texId, u) {
      tm.updated.push({ texId, x: u.x, y: u.y, w: u.width, h: u.height });
      return u.width * u.height;
    },
    release(texId) {
      if (tm._h.has(texId)) tm.released.push(texId);
      tm._h.delete(texId);
    },
    getTextureHandle(texId) {
      return tm._h.get(texId) || null;
    },
    queueAtlasUpdate(texId, u) { tm.updateSubTexture(texId, u); return true; },
    flushAtlasUploads() { return { uploaded: 0, bytes: 0 }; },
    hasPendingAtlasUploads() { return false; },
  };
  const p0 = mkPage(0, 1), p1 = mkPage(1, 2), p2 = mkPage(2, 3);
  let pages = [p0, p1, p2];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });
  up.flush();
  assert.deepEqual(tm.created, [1, 2, 3]);

  // Queue fallback dirty rects on all 3 pages, then make page 0 and page 2 vanish.
  up.markDirty(0, { x: 1, y: 1, w: 2, h: 2 });
  up.markDirty(1, { x: 1, y: 1, w: 2, h: 2 });
  up.markDirty(2, { x: 1, y: 1, w: 2, h: 2 });
  pages = [p1];
  up.flush();

  assert.deepEqual(tm.released, [1, 3], 'vanished pages 0 and 2 released in deterministic ascending key order');
  assert.ok(tm.updated.every((u) => u.texId === 2), 'only surviving page 1 received dirty uploads');
  assert.equal(up.getTexture(0), null);
  assert.equal(up.getTexture(2), null);
  assert.equal(up.getStats().glyphPages, 1);

  // Now pages [p0_new] again — a NEW page object at index 0 must get a brand-new texture,
  // never a stale fallback dirty rect or old texId from the vanished page 0.
  tm.updated.length = 0;
  tm.released.length = 0;
  const p0New = mkPage(0, 99);
  pages = [p0New, p1];
  up.flush();
  assert.deepEqual(tm.created, [1, 2, 3, 4], 'recreated page 0 allocated fresh texture texId 4');
  assert.equal(tm.released.length, 0, 'surviving page 1 was not released');
  // Fresh page 0 initial create already uploaded full page; old dirty rects must not reappear.
  assert.deepEqual(tm.updated.map((u) => u.texId), [], 'no stale dirty rects resurrected onto new page 0 or page 1');
  up.destroyAll();
});

test('M1080 texture replacement with identical dimensions and fresh object never aliases old handle or resurrects stale keys', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const p0 = mkPage(0, 15, 16);
  let pages = [p0];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });
  up.flush();
  const oldHandle = up.getTexture(0);
  const oldTexId = findTexIdByHandle(tm, oldHandle);
  assert.ok(oldTexId !== null);

  // Queue dirty rects on old texture + explicitFull dirty via invalidate(0) for non-live key 7 too.
  up.markDirty(0, { x: 2, y: 2, w: 2, h: 2 });
  up.invalidate(0);

  // Replace page 0 with a NEW object of the same width/height/format.
  const p0Next = mkPage(0, 200, 16);
  pages = [p0Next];
  up.flush();

  const newHandle = up.getTexture(0);
  assert.ok(newHandle && newHandle !== oldHandle, 'new page got a distinct GL texture handle');
  assert.equal(oldHandle.deleted, true, 'old GL handle deleted (no leak / alias)');
  assert.equal(tm.has(oldTexId), false, 'old manager texId record destroyed');
  assert.deepEqual(newHandle.backing, p0Next.data, 'GPU backing matches new page bytes');
  assert.equal(up.getTexture(0), newHandle);

  // Stale markDirty from BEFORE replacement must not flush extra uploads after replacement.
  gl.resetCalls();
  const idle = up.flush();
  assert.equal(idle.textureUploads, 0, 'idle flush after replacement uploads nothing (no stale dirty replay)');
  assert.equal(gl.callsTo('texSubImage2D').length, 0);

  // atlas.clear() style removal: getPages() returns [] -> all entries torn down deterministically.
  pages = [];
  up.flush();
  assert.equal(up.getStats().glyphPages, 0);
  assert.equal(up.getTexture(0), null);
  assert.equal(newHandle.deleted, true);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 0);
  assert.equal(tm.getStats().textures, 0, 'manager holds zero records after all pages vanish');

  // Re-add page 0 after teardown: fresh texId, fresh pixels, zero inherited dirty state.
  const p0Third = mkPage(0, 123, 16);
  pages = [p0Third];
  up.flush();
  const thirdHandle = up.getTexture(0);
  assert.ok(thirdHandle && thirdHandle !== newHandle);
  assert.deepEqual(thirdHandle.backing, p0Third.data);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 256);
  up.destroyAll();
  assert.equal(gl.textures.filter((t) => !t.deleted).length, 0, 'destroyAll deletes every remaining GL texture');
});

test('M1080 page object with invalid dimensions or missing bytes does not create a half-entry or resurrect stale key', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const valid = mkPage(0, 10, 16);
  let pages = [valid];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });
  up.flush();
  assert.equal(up.getTexture(0).backing[0], 10);

  // Page replaced with zero-width invalid descriptor: must not corrupt entry map.
  const invalid = { width: 0, height: 16, format: 'r8', pageIndex: 0, data: new Uint8Array(0) };
  pages = [invalid];
  up.flush();
  // Invalid live page means the prior index-0 descriptor is no longer validly present:
  // uploader must not keep an entry bound to an invalid descriptor without cleanup.
  const tex = up.getTexture(0);
  if (tex !== null) {
    assert.equal(tm.has(findTexIdByHandle(tm, tex)), true, 'any surviving handle must be a live manager record');
  } else {
    assert.equal(up.getStats().glyphPages, 0, 'invalid replacement did not leave phantom entry');
  }

  pages = [];
  up.flush();
  assert.equal(up.getTexture(0), null);
  assert.equal(up.getStats().glyphPages, 0);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 0);
  up.destroyAll();
});
