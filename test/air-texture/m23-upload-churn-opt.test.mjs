// M23: upload-churn / dirty-subrect cost optimizations.
// Pure Node mock GL — no Chrome. Pins the reduced state-query behavior:
// - idle flush()/draw-hook skips the full UNPACK/active/binding/PBO bracket;
// - flushAtlasUploads snapshots/pins UNPACK and PBO once per flush (nested
//   per-rect sections reuse the outer pin);
// - batcher coalesced snapshots are cached across peek()/consume() and
//   invalidated on new marks while staying mutation-isolated;
// - deferred pixel-data queue blits full-row data directly into the mirror;
// - uploader shadow stays in lockstep across flushes for duplicate-rect dedupe.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createAtlasUploadBatcher } from '../../src/air-texture/atlas-dirty.mjs';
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

const C = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_IMAGE_HEIGHT: 0x806e,
  UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
  BROWSER_DEFAULT_WEBGL: 0x9244,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
});

const UNPACK_PNAMES = Object.freeze([
  C.UNPACK_FLIP_Y_WEBGL,
  C.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
  C.UNPACK_ALIGNMENT,
  C.UNPACK_SKIP_PIXELS,
  C.UNPACK_SKIP_ROWS,
  C.UNPACK_ROW_LENGTH,
  C.UNPACK_IMAGE_HEIGHT,
  C.UNPACK_COLORSPACE_CONVERSION_WEBGL,
]);

function createStateGL() {
  const gl = createMockGL();
  gl.TEXTURE_BINDING_2D = C.TEXTURE_BINDING_2D;
  gl.ACTIVE_TEXTURE = C.ACTIVE_TEXTURE;
  gl.TEXTURE0 = C.TEXTURE0;
  gl.UNPACK_ROW_LENGTH = C.UNPACK_ROW_LENGTH;
  gl.UNPACK_IMAGE_HEIGHT = C.UNPACK_IMAGE_HEIGHT;
  gl.UNPACK_COLORSPACE_CONVERSION_WEBGL = C.UNPACK_COLORSPACE_CONVERSION_WEBGL;
  gl.BROWSER_DEFAULT_WEBGL = C.BROWSER_DEFAULT_WEBGL;
  gl.PIXEL_UNPACK_BUFFER = C.PIXEL_UNPACK_BUFFER;
  gl.PIXEL_UNPACK_BUFFER_BINDING = C.PIXEL_UNPACK_BUFFER_BINDING;
  gl.UNPACK_ALIGNMENT = C.UNPACK_ALIGNMENT;
  gl.UNPACK_SKIP_PIXELS = C.UNPACK_SKIP_PIXELS;
  gl.UNPACK_SKIP_ROWS = C.UNPACK_SKIP_ROWS;
  gl.UNPACK_FLIP_Y_WEBGL = C.UNPACK_FLIP_Y_WEBGL;
  gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL = C.UNPACK_PREMULTIPLY_ALPHA_WEBGL;
  gl.UNPACK_ROW_LENGTH = C.UNPACK_ROW_LENGTH;
  gl.UNPACK_IMAGE_HEIGHT = C.UNPACK_IMAGE_HEIGHT;
  gl.UNPACK_COLORSPACE_CONVERSION_WEBGL = C.UNPACK_COLORSPACE_CONVERSION_WEBGL;
  for (const pname of UNPACK_PNAMES) {
    if (!gl.pixelStore.has(pname)) gl.pixelStore.set(pname, 0);
  }
  gl.pixelStore.set(C.UNPACK_COLORSPACE_CONVERSION_WEBGL, C.BROWSER_DEFAULT_WEBGL);
  gl.pixelStore.set(C.UNPACK_ALIGNMENT, 4);
  const pboSentinel = { pbo: 'host' };
  let pboBinding = pboSentinel;
  gl.getParameter = function getParameter(pname) {
    gl.calls.push({ method: 'getParameter', args: [pname], activeUnit: gl.activeUnit });
    if (pname === C.ACTIVE_TEXTURE) return C.TEXTURE0 + gl.activeUnit;
    if (pname === C.TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (pname === C.PIXEL_UNPACK_BUFFER_BINDING) return pboBinding;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    gl.calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit: gl.activeUnit });
    if (target === C.PIXEL_UNPACK_BUFFER) pboBinding = buffer;
  };
  gl.drawCalls = [];
  gl.drawArrays = function drawArrays(...args) {
    gl.calls.push({ method: 'drawArrays', args, activeUnit: gl.activeUnit });
    gl.drawCalls.push(args);
  };
  Object.defineProperty(gl, 'pboBinding', { get: () => pboBinding });
  gl.pboSentinel = pboSentinel;
  return gl;
}

function callCounts(gl) {
  const counts = {};
  for (const c of gl.calls) counts[c.method] = (counts[c.method] || 0) + 1;
  return counts;
}

function mkPage(pageIndex, fill = 10, size = 16) {
  return {
    width: size,
    height: size,
    format: 'r8',
    pageIndex,
    data: new Uint8Array(size * size).fill(fill),
  };
}

test('M23 idle atlas flush and idle draw hook issue zero GL state queries and zero uploads', () => {
  const gl = createStateGL();
  const tm = createTextureManager({ gl });
  const pages = [mkPage(0, 7)];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });

  // Seed host state and create the page texture.
  gl.activeTexture(GL.TEXTURE0 + 2);
  gl.bindTexture(GL.TEXTURE_2D, { host: 'unit2' });
  gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
  const created = up.flush();
  assert.equal(created.textureUploads, 1, 'initial flush created and uploaded the page');
  assert.equal(gl.activeUnit, 2, 'initial flush restored host active unit');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true);
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8);
  assert.equal(gl.pboBinding, gl.pboSentinel, 'initial flush restored host PBO');

  // Steady state: no dirty pages/rects -> sync/flush/flushBeforeDraw and a draw
  // go straight to the draw without any GL state snapshot/pin/restore or upload.
  gl.resetCalls();
  const synced = up.sync();
  assert.equal(synced.textureUploads, 0);
  assert.equal(up.flush().textureUploads, 0);
  assert.equal(up.flushBeforeDraw().textureUploads, 0);
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  const idleCounts = callCounts(gl);
  assert.equal(idleCounts.getParameter, undefined, 'idle flush/draw issues no getParameter state queries');
  assert.equal(idleCounts.pixelStorei, undefined, 'idle flush/draw issues no pixelStorei calls');
  assert.equal(idleCounts.activeTexture, undefined, 'idle flush/draw issues no activeTexture switches');
  assert.equal(idleCounts.bindTexture, undefined, 'idle flush/draw issues no bindTexture calls');
  assert.equal(idleCounts.texSubImage2D, undefined, 'idle flush/draw issues no texSubImage2D');
  assert.equal(idleCounts.drawArrays, 1, 'the real draw ran exactly once');
  assert.equal(gl.activeUnit, 2, 'host active unit untouched');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, 'host FLIP_Y untouched');
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, 'host ALIGNMENT untouched');

  // A real dirty rect still takes the full flush path inside the draw hook and
  // uploads the changed pixel before the draw samples.
  pages[0].data[3] = 99;
  up.markDirty(0, { x: 3, y: 0, w: 1, h: 1 });
  gl.resetCalls();
  gl.drawCalls.length = 0;
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  const dirtyCounts = callCounts(gl);
  assert.ok(dirtyCounts.texSubImage2D >= 1, 'dirty draw hook uploaded the dirty rect');
  assert.ok(dirtyCounts.getParameter > 0, 'dirty flush took the state bracket');
  assert.equal(up.getTexture(0).backing[3], 99, 'dirty pixel landed in the atlas texture');
  assert.equal(gl.activeUnit, 2, 'dirty draw hook restored host active unit');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true);
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8);
  assert.equal(gl.pboBinding, gl.pboSentinel, 'dirty draw hook restored host PBO');
  assert.equal(gl.drawCalls.length, 1, 'dirty draw reached the real drawArrays');
  up.destroyAll();
});

test('M23 flushAtlasUploads snapshots/pins UNPACK and PBO once per flush and skips all state work when idle', () => {
  const gl = createStateGL();
  const tm = createTextureManager({ gl });
  const W = 64;
  const H = 64;
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  tm.updateSubTexture(texId, { x: 2, y: 2, width: 4, height: 4, data: new Uint8Array(16).fill(1), defer: true });
  tm.updateSubTexture(texId, { x: 40, y: 40, width: 4, height: 4, data: new Uint8Array(16).fill(2), defer: true });

  gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);
  gl.resetCalls();
  const res = tm.flushAtlasUploads();
  assert.equal(res.uploaded, 2, 'two disjoint rects uploaded');

  const pboQueries = gl.callsTo ? gl.callsTo('getParameter').filter((c) => c.args[0] === C.PIXEL_UNPACK_BUFFER_BINDING) : [];
  assert.equal(pboQueries.length, 1, 'PBO binding queried once per flush (nested per-rect sections reuse it)');
  const bindBufferCalls = gl.calls.filter((c) => c.method === 'bindBuffer');
  assert.equal(bindBufferCalls.length, 2, 'PBO unbound once and restored once');
  assert.deepEqual(bindBufferCalls[0].args, [C.PIXEL_UNPACK_BUFFER, null]);
  assert.deepEqual(bindBufferCalls[1].args, [C.PIXEL_UNPACK_BUFFER, gl.pboSentinel]);
  const alignmentPins = gl.calls.filter((c) => c.method === 'pixelStorei' && c.args[0] === C.UNPACK_ALIGNMENT && c.args[1] === 1);
  assert.equal(alignmentPins.length, 1, 'UNPACK tuple pinned once for the whole flush');
  assert.equal(gl.pboBinding, gl.pboSentinel, 'host PBO restored');
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, 'host ALIGNMENT restored');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, 'host FLIP_Y restored');
  const uploads = tm.getTextureHandle(texId).subUploads.slice(-2);
  assert.equal(uploads.length, 2);
  for (const up of uploads) {
    assert.equal(up.unpack.alignment, 1, 'each transfer ran pinned');
    assert.equal(up.unpack.flipY, false);
  }

  // Idle flush: zero state queries, zero binds, zero uploads.
  gl.resetCalls();
  const idle = tm.flushAtlasUploads();
  assert.deepEqual(idle, { uploaded: 0, rects: 0, bytes: 0 });
  const counts = callCounts(gl);
  assert.equal(counts.getParameter, undefined, 'idle flushAtlasUploads queries nothing');
  assert.equal(counts.pixelStorei, undefined, 'idle flushAtlasUploads pins/restores nothing');
  assert.equal(counts.activeTexture, undefined, 'idle flushAtlasUploads switches no unit');
  assert.equal(counts.bindTexture, undefined, 'idle flushAtlasUploads binds nothing');
  assert.equal(counts.bindBuffer, undefined, 'idle flushAtlasUploads touches no PBO');
  assert.equal(counts.texSubImage2D, undefined, 'idle flushAtlasUploads uploads nothing');
  assert.equal(tm.hasPendingAtlasUploads(), false, 'manager pending probe false after flush');
  tm.destroyAll();
});

test('M23 textureManager opt-in draw hook skips state work when idle and flushes/restores when dirty', () => {
  const gl = createStateGL();
  const tm = createTextureManager({ gl, autoFlushOnDraw: true });
  const W = 32;
  const H = 32;
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H).fill(4) });
  gl.activeTexture(GL.TEXTURE0 + 3);
  gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);

  gl.resetCalls();
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  const idleCounts = callCounts(gl);
  assert.equal(idleCounts.getParameter, undefined, 'idle draw hook queries no state');
  assert.equal(idleCounts.pixelStorei, undefined, 'idle draw hook touches no UNPACK flags');
  assert.equal(idleCounts.activeTexture, undefined, 'idle draw hook switches no unit');
  assert.equal(idleCounts.bindTexture, undefined, 'idle draw hook binds nothing');
  assert.equal(idleCounts.drawArrays, 1, 'idle draw ran exactly once');

  tm.updateSubTexture(texId, { x: 6, y: 6, width: 2, height: 2, data: new Uint8Array(4).fill(88), defer: true });
  assert.equal(tm.hasPendingAtlasUploads(texId), true, 'pending probe sees queued rects');
  assert.equal(tm.hasPendingAtlasUploads(), true);
  gl.resetCalls();
  gl.drawArrays(0, 0, 3);
  const dirtyCounts = callCounts(gl);
  assert.equal(dirtyCounts.texSubImage2D, 1, 'dirty draw hook uploaded the deferred rect');
  assert.ok(dirtyCounts.getParameter > 0, 'dirty draw hook snapshotted state');
  assert.equal(tm.getTextureHandle(texId).backing[6 * W + 6], 88, 'deferred pixel landed');
  assert.equal(gl.activeUnit, 3, 'dirty draw hook restored active unit');
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, 'dirty draw hook restored ALIGNMENT');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, 'dirty draw hook restored FLIP_Y');
  assert.equal(tm.hasPendingAtlasUploads(), false, 'pending cleared after draw-hook flush');
  tm.destroyAll();
});

test('M23 batcher caches coalesced snapshots across peek/consume and invalidates on new marks', () => {
  const b = createAtlasUploadBatcher({ maxRects: 4, unionAreaRatio: 1.5 });
  assert.equal(b.hasAnyPending(), false, 'fresh batcher has no pending work');

  b.markDirty('p', { x: 0, y: 0, w: 4, h: 4 }, { width: 64, height: 64 });
  b.markDirty('p', { x: 40, y: 40, w: 4, h: 4 }, { width: 64, height: 64 });
  assert.equal(b.hasAnyPending(), true);
  const first = b.peek('p');
  assert.equal(first.rects.length, 2);
  // Mutating a peek snapshot must not corrupt the cached/internal state.
  first.rects[0].x = 999;
  first.rects.push({ x: 1, y: 1, w: 1, h: 1, width: 1, height: 1 });
  const second = b.peek('p');
  assert.deepEqual(
    second.rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })),
    [{ x: 0, y: 0, w: 4, h: 4 }, { x: 40, y: 40, w: 4, h: 4 }],
    'cached coalesced snapshot still intact after snapshot mutation',
  );

  // A new mark invalidates the cached snapshot and merges into it.
  b.markDirty('p', { x: 1, y: 1, w: 2, h: 2 }, { width: 64, height: 64 });
  const third = b.peek('p');
  assert.equal(third.rects.length, 2, 'overlapping new rect absorbed into existing rect');
  const sortRects = (rects) => rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })).sort((a, c) => (a.x - c.x) || (a.y - c.y));
  assert.deepEqual(
    sortRects(third.rects),
    [{ x: 0, y: 0, w: 4, h: 4 }, { x: 40, y: 40, w: 4, h: 4 }],
  );

  // consume returns the same snapshot shape and clears pending state; a
  // second consume of the same key is the empty snapshot and creates nothing.
  const snap = b.consume('p');
  assert.equal(snap.full, false);
  assert.deepEqual(
    sortRects(snap.rects),
    [{ x: 0, y: 0, w: 4, h: 4 }, { x: 40, y: 40, w: 4, h: 4 }],
  );
  assert.equal(b.hasAnyPending(), false);
  assert.deepEqual(b.consume('p'), { full: false, rects: [] });
  assert.equal(b.hasPending('p'), false);

  // Full mark clears rects/cache and reports pending; restore(full) round-trips.
  b.markFull('p');
  assert.equal(b.hasAnyPending(), true);
  const fullSnap = b.peek('p');
  assert.deepEqual(fullSnap, { full: true, rects: [] });
  assert.deepEqual(b.consume('p'), { full: true, rects: [] });
  assert.equal(b.restore('p', fullSnap), true);
  assert.deepEqual(b.peek('p'), { full: true, rects: [] });
  assert.equal(b.hasAnyPending(), true);

  // Entries dirtied during a failed attempt are preserved when the old
  // snapshot restores (cache rebuilds with both).
  const b2 = createAtlasUploadBatcher();
  b2.markDirty('k', { x: 0, y: 0, w: 5, h: 5 }, { width: 64, height: 64 });
  const beforeFail = b2.peek('k');
  b2.consume('k');
  b2.markDirty('k', { x: 20, y: 20, w: 5, h: 5 }, { width: 64, height: 64 });
  b2.restore('k', beforeFail);
  const merged = b2.peek('k');
  assert.equal(merged.rects.length, 2, 'restored pre-attempt rect plus during-attempt rect');
});

// P2-1 (M23 R2): mergeOwner runs before rect normalization, so a mark whose
// rect fails normalization can still shrink the key's owner width/height.
// peek() re-derives bounds from the owner map (pre-cache semantics): the
// cached snapshot coalesced under the old 64x64 bounds must be invalidated
// by such a failed mark, and the next peek re-coalesces under 16x16 —
// dropping the now out-of-bounds rect while hasPending stays true (the
// tracked rect is retained, only its bounds interpretation moves).
test('M23 batcher failed mark with shrunk owner dims invalidates the cached snapshot (P2-1)', () => {
  const b = createAtlasUploadBatcher({ maxRects: 10 });
  assert.equal(b.markDirty('k', { x: 40, y: 40, w: 4, h: 4 }, { width: 64, height: 64 }), true);
  const first = b.peek('k'); // builds the cache under 64x64
  assert.deepEqual(
    first.rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })),
    [{ x: 40, y: 40, w: 4, h: 4 }],
  );
  // Out of bounds under the new 16x16 owners: the mark fails (false) but the
  // owner shrink must still invalidate the stale snapshot.
  assert.equal(b.markDirty('k', { x: 100, y: 20, w: 4, h: 4 }, { width: 16, height: 16 }), false);
  assert.equal(b.hasPending('k'), true, 'tracked rect retained across the failed mark');
  assert.deepEqual(b.peek('k'), { full: false, rects: [] }, 'peek re-coalesces under 16x16 and drops the out-of-bounds rect');
  // A subsequent in-bounds mark under the shrunk owners works normally.
  assert.equal(b.markDirty('k', { x: 1, y: 1, w: 2, h: 2 }, { width: 16, height: 16 }), true);
  assert.deepEqual(
    b.peek('k').rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })),
    [{ x: 1, y: 1, w: 2, h: 2 }],
  );
});

test('M23 queueAtlasUpdate deferred data blit takes the direct-copy fast path and the clipped-offset path exactly', () => {
  const W = 16;
  const H = 16;
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H).fill(3) });
  const handle = tm.getTextureHandle(texId);

  // Full-row data from the data origin: mirrors directly without an
  // intermediate tightly packed copy.
  const patch1 = new Uint8Array(4 * 2).fill(9);
  tm.queueAtlasUpdate(texId, { x: 1, y: 1, w: 4, h: 2, data: patch1 });
  // Negative-origin rect clipped to the atlas: local data offset (x=2..3).
  const patch2 = new Uint8Array(4 * 2);
  for (let i = 0; i < patch2.length; i += 1) patch2[i] = 50 + i;
  tm.queueAtlasUpdate(texId, { x: -2, y: 10, w: 4, h: 2, data: patch2 });

  const flushed = tm.flushAtlasUploads();
  assert.ok(flushed.uploaded >= 1, 'deferred queue flushed');
  const expected = new Uint8Array(W * H).fill(3);
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < 4; col += 1) expected[(1 + row) * W + 1 + col] = 9;
  }
  for (let row = 0; row < 2; row += 1) {
    for (let col = 2; col < 4; col += 1) expected[(10 + row) * W + (col - 2)] = patch2[row * 4 + col];
  }
  assert.deepEqual(handle.backing, expected, 'fast-path and clipped-offset blits match exact pixel placement');
  tm.destroyAll();
});

test('M23 uploader dirty-rect shadow stays in lockstep across flushes (duplicate rect dedupes)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const page = mkPage(0, 5, 16);
  const up = createGlyphAtlasUploader({ page, textureManager: tm });
  up.flush();
  const handle = up.getTexture(0);

  page.data[2 * 16 + 2] = 77;
  up.markDirty(0, { x: 2, y: 2, w: 3, h: 3 });
  // Second notification with bytes already queued (shadow updated by the
  // first) must not enqueue a duplicate rect.
  up.markDirty(0, { x: 2, y: 2, w: 3, h: 3 });
  const r1 = up.flush();
  assert.equal(r1.textureUploads, 1, 'one coalesced upload for the changed rect');
  assert.equal(handle.backing[2 * 16 + 2], 77, 'changed pixel reached the texture');

  // Same rect re-marked with unchanged bytes dedupes against the refreshed
  // shadow and the idle flush performs zero uploads.
  up.markDirty(0, { x: 2, y: 2, w: 3, h: 3 });
  const r2 = up.flush();
  assert.equal(r2.textureUploads, 0, 'unchanged duplicate rect uploads nothing');
  assert.equal(up.getStats().pendingDirtyPages, 0, 'no dirty bookkeeping left behind');

  // A real change in the same rect uploads again.
  page.data[2 * 16 + 3] = 88;
  up.markDirty(0, { x: 2, y: 2, w: 3, h: 3 });
  const r3 = up.flush();
  assert.equal(r3.textureUploads, 1, 'real change re-uploads after shadow refresh');
  assert.equal(handle.backing[2 * 16 + 3], 88);
  up.destroyAll();
});

test('M23 glyph-page allocator uploader idle probe skips state work; blit/clear still flush', () => {
  const gl = createStateGL();
  const page = createGlyphPageAllocator({ width: 64, height: 64, format: 'r8', padding: 1 });
  const up = createGlyphAtlasUploader({ page, gl });
  page.blit({ x: 1, y: 1, width: 8, height: 8, data: new Uint8Array(64).fill(41) });
  const created = up.sync();
  assert.equal(created.textureUploads, 1, 'initial allocator page created and uploaded');

  gl.resetCalls();
  up.sync();
  up.flush();
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  const idle = callCounts(gl);
  assert.equal(idle.getParameter, undefined, 'idle allocator-backed flush/draw queries no state');
  assert.equal(idle.pixelStorei, undefined, 'idle allocator-backed flush/draw pins nothing');
  assert.equal(idle.activeTexture, undefined, 'idle allocator-backed flush/draw switches no unit');
  assert.equal(idle.texSubImage2D, undefined, 'idle allocator-backed flush/draw uploads nothing');
  assert.equal(idle.drawArrays, 1, 'idle draw ran');

  // Page-level clear() marks dirtyFull; the next draw-hook flush replaces the
  // whole page so stale ink disappears.
  page.clear();
  page.blit({ x: 10, y: 10, width: 4, height: 4, data: new Uint8Array(16).fill(99) });
  const gl2CallsBefore = gl.callsTo('texSubImage2D').length;
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.ok(gl.callsTo('texSubImage2D').length > gl2CallsBefore, 'clear+blit flushed on next draw');
  assert.deepEqual(up.getTexture(0).backing, page.getPixels(), 'GPU page matches cleared/re-blitted allocator pixels');
  assert.equal(up.getTexture(0).backing[1 * 64 + 1], 0, 'cleared ink removed');
  assert.equal(up.getTexture(0).backing[10 * 64 + 10], 99, 'new blit present');
  up.destroyAll();
});
