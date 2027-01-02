// M450: per-upload getParameter polling cutover to the shared tracked GL state
// cache (air-composite/gl-state-tracker.mjs). A counting fake GL asserts that
// the hot texture bind/upload paths issue no repeated getParameter polls once
// the cache is seeded, that restores still land on the caller's exact bindings,
// and that untracked PBO queries keep their live-query behavior.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { GL, createMockGL } from './helpers.mjs';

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
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
});

function createCountingGL() {
  const gl = createMockGL();
  Object.assign(gl, {
    TEXTURE_BINDING_2D: C.TEXTURE_BINDING_2D,
    ACTIVE_TEXTURE: C.ACTIVE_TEXTURE,
    TEXTURE0: C.TEXTURE0,
    UNPACK_ROW_LENGTH: C.UNPACK_ROW_LENGTH,
    UNPACK_FLIP_Y_WEBGL: C.UNPACK_FLIP_Y_WEBGL,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: C.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
    UNPACK_ALIGNMENT: C.UNPACK_ALIGNMENT,
    UNPACK_SKIP_PIXELS: C.UNPACK_SKIP_PIXELS,
    UNPACK_SKIP_ROWS: C.UNPACK_SKIP_ROWS,
    PIXEL_UNPACK_BUFFER: C.PIXEL_UNPACK_BUFFER,
    PIXEL_UNPACK_BUFFER_BINDING: C.PIXEL_UNPACK_BUFFER_BINDING,
  });
  for (const pname of [
    C.UNPACK_SKIP_PIXELS, C.UNPACK_SKIP_ROWS, C.UNPACK_FLIP_Y_WEBGL,
    C.UNPACK_PREMULTIPLY_ALPHA_WEBGL, C.UNPACK_ALIGNMENT, C.UNPACK_ROW_LENGTH,
    C.UNPACK_IMAGE_HEIGHT, C.UNPACK_COLORSPACE_CONVERSION_WEBGL,
  ]) {
    if (!gl.pixelStore.has(pname)) gl.pixelStore.set(pname, 0);
  }
  gl.pixelStore.set(C.UNPACK_COLORSPACE_CONVERSION_WEBGL, 0x9244);
  gl.pixelStore.set(C.UNPACK_ALIGNMENT, 4);
  // UNPACK_IMAGE_HEIGHT / UNPACK_COLORSPACE_CONVERSION_WEBGL are outside
  // gl-state-tracker's tracked pixel-store set; contexts exposing them get a
  // per-bracket live query by design (M1463). Keep them unexposed here so the
  // M450 cutover test measures the tracked UNPACK tuple path.
  delete gl.UNPACK_IMAGE_HEIGHT;
  delete gl.UNPACK_COLORSPACE_CONVERSION_WEBGL;
  gl.pixelStore.delete(C.UNPACK_IMAGE_HEIGHT);
  gl.pixelStore.delete(C.UNPACK_COLORSPACE_CONVERSION_WEBGL);
  let pboBinding = null;
  const enabledCaps = new Set();
  gl.isEnabled = function isEnabled(cap) { return enabledCaps.has(cap); };
  gl.enable = function enable(cap) { enabledCaps.add(cap); };
  gl.disable = function disable(cap) { enabledCaps.delete(cap); };
  const TRACKED_PNAMES = new Set([
    C.ACTIVE_TEXTURE, C.TEXTURE_BINDING_2D, C.UNPACK_ALIGNMENT, C.UNPACK_SKIP_PIXELS,
    C.UNPACK_SKIP_ROWS, C.UNPACK_ROW_LENGTH, C.UNPACK_FLIP_Y_WEBGL,
    C.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
  ]);
  const counts = { getParameter: 0, tracked: 0, byPname: new Map() };
  gl.counts = counts;
  gl.getParameter = function getParameter(pname) {
    counts.getParameter += 1;
    if (TRACKED_PNAMES.has(pname)) counts.tracked += 1;
    counts.byPname.set(pname, (counts.byPname.get(pname) || 0) + 1);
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
  gl.drawArrays = function drawArrays(...args) {
    gl.calls.push({ method: 'drawArrays', args, activeUnit: gl.activeUnit });
  };
  gl.resetCounts = () => {
    counts.getParameter = 0;
    counts.tracked = 0;
    counts.byPname.clear();
  };
  return gl;
}

test('M450 texture-manager hot upload/bind path issues zero getParameter after the one-time seed', () => {
  const gl = createCountingGL();
  const tm = createTextureManager({ gl });
  const tex = tm.createTexture({ width: 16, height: 16, format: 'r8', data: new Uint8Array(256) });
  const handle = tm.getTextureHandle(tex);
  // Warm the tracker seed + wrapped mutators once.
  tm.updateSubTexture(tex, { x: 0, y: 0, width: 4, height: 4, data: new Uint8Array(16).fill(3) });

  gl.resetCounts();
  gl.resetCalls();
  for (let i = 0; i < 20; i += 1) {
    tm.updateSubTexture(tex, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(i + 1) });
    tm.bindTexture(tex, 0);
  }
  assert.equal(gl.counts.tracked, 0, 'no tracked getParameter polling across repeated uploads/binds');
  assert.equal(gl.counts.byPname.get(C.PIXEL_UNPACK_BUFFER_BINDING) || 0, 20, 'only the untracked PBO pname is queried once per upload bracket');
  assert.equal(gl.boundByUnit.get(0), handle, 'upload/bind still lands on the target texture');

  // Restores still honor the caller's live bindings: external rebind is observed
  // through the tracker (wrapped mutator), so the next upload rebinds explicitly.
  const external = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0 + 3);
  gl.bindTexture(C.TEXTURE_2D, external);
  gl.resetCounts();
  tm.updateSubTexture(tex, { x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(9) });
  assert.equal(gl.counts.tracked, 0, 'external rebind handled without a tracked GL poll');
  assert.equal(gl.activeUnit, 3, 'caller active unit restored');
  assert.equal(gl.boundByUnit.get(3), external, 'caller binding on unit 3 untouched');
  assert.equal(gl.boundByUnit.get(0), handle, 'upload rebound the manager texture on unit 0');
  tm.destroyAll();
});

test('M450 glyph atlas uploader flush/upload pins and restores state without per-upload getParameter polls', () => {
  const gl = createCountingGL();
  const tm = createTextureManager({ gl });
  const page = {
    width: 16,
    height: 16,
    format: 'r8',
    pageIndex: 0,
    data: new Uint8Array(256).fill(7),
  };
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => [page] }, textureManager: tm });
  // Host state + first create flush seeds the tracker.
  gl.activeTexture(GL.TEXTURE0 + 2);
  gl.bindTexture(C.TEXTURE_2D, { host: 'unit2' });
  gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
  up.flush();
  const handle = up.getTexture(0);
  assert.ok(handle);

  // Dirty sub-rect flush on the steady-state hot path.
  page.data[3 * 16 + 5] = 200;
  up.markDirty(0, { x: 5, y: 3, w: 1, h: 1 });
  gl.resetCounts();
  gl.resetCalls();
  up.flush();
  assert.equal(gl.counts.tracked, 0, 'dirty flush snapshot/pin/restore issues no tracked getParameter');
  assert.equal(gl.activeUnit, 2, 'host active unit restored');
  assert.equal(gl.boundByUnit.get(2).host, 'unit2', 'host unit-2 binding restored');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, 'host FLIP_Y restored');
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, 'host ALIGNMENT restored');
  assert.equal(handle.backing[3 * 16 + 5], 200, 'dirty pixel reached the atlas texture');

  // Draw hook save/restore also runs query-free and restores unit 0 for the draw.
  const drawHandle = { host: 'draw-tex' };
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(C.TEXTURE_2D, drawHandle);
  page.data[4 * 16 + 6] = 111;
  up.markDirty(0, { x: 6, y: 4, w: 1, h: 1 });
  gl.resetCounts();
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.equal(gl.counts.tracked, 0, 'draw hook save/restore issues no tracked getParameter');
  assert.equal(gl.boundByUnit.get(0), drawHandle, 'draw samples the caller-bound texture');
  assert.equal(handle.backing[4 * 16 + 6], 111, 'draw hook flushed the dirty pixel');
  up.destroyAll();
});

test('M450 image registry and resource uploader preserve state across load/upload without repeated getParameter', async () => {
  const gl = createCountingGL();
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ data: new Uint8Array(4 * 4 * 4).fill(11), width: 4, height: 4 }),
  });
  const uploader = createImageResourceUploader({ textureManager: tm, gl });

  gl.activeTexture(GL.TEXTURE0 + 1);
  const hostTex = { host: 'unit1' };
  gl.bindTexture(C.TEXTURE_2D, hostTex);
  gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);

  // Warm the tracker seed once via a first upload, then count steady-state work.
  registry.registerResource('img-a', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('img-a');
  uploader.upload('src-a', { data: new Uint8Array(4 * 4 * 4).fill(5), width: 4, height: 4 });
  assert.equal(gl.activeUnit, 1, 'registry/resource upload restores the caller active unit');
  assert.equal(gl.boundByUnit.get(1), hostTex, 'caller binding on unit 1 preserved');
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, 'caller UNPACK_ALIGNMENT restored');
  assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, 'caller UNPACK_FLIP_Y restored');

  gl.resetCounts();
  for (let i = 0; i < 5; i += 1) {
    uploader.upload(`src-${i}`, { data: new Uint8Array(4 * 4 * 4).fill(i + 1), width: 4, height: 4 });
  }
  assert.equal(gl.counts.tracked, 0, 'repeated resource uploads issue no tracked getParameter polling');
  assert.equal(gl.activeUnit, 1, 'caller active unit still restored');
  assert.equal(gl.boundByUnit.get(1), hostTex, 'caller unit-1 binding still preserved');
  assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, 'caller UNPACK_ALIGNMENT still restored');
  uploader.releaseAll();
  registry.releaseAll();
  tm.destroyAll();
});

test('M450 PIXEL_UNPACK_BUFFER (untracked pname) keeps its live query and restore behavior', () => {
  const gl = createCountingGL();
  const tm = createTextureManager({ gl });
  const tex = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  tm.updateSubTexture(tex, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4) });

  const pbo = { pbo: 'host' };
  gl.bindBuffer(C.PIXEL_UNPACK_BUFFER, pbo);
  gl.resetCounts();
  gl.resetCalls();
  tm.updateSubTexture(tex, { x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(2) });
  const pboQueries = gl.counts.byPname.get(C.PIXEL_UNPACK_BUFFER_BINDING) || 0;
  assert.equal(pboQueries, 1, 'untracked PBO binding is still queried live once per upload bracket');
  // The upload ran with no PBO bound, then restored the exact previous binding.
  const bindBuffers = gl.calls.filter((c) => c.method === 'bindBuffer');
  assert.deepEqual(bindBuffers.map((c) => c.args[1]), [null, pbo]);
  assert.equal(gl.activeUnit, 0, 'active unit restored');
  tm.destroyAll();
});

// Minimal custom manager (M1080 style): gl + createTexture/release only, no
// restorePrimaryBinding / saveUploadContextForDraw. This is the path where a
// pre-seed raw mutator reference in the snapshot would bypass the tracker's
// wrappers and desync its cached unit-0 binding from live GL.
function createMinimalManager(gl) {
  let nextId = 1;
  const handles = new Map();
  return {
    gl,
    createTexture(opts) {
      const h = gl.createTexture();
      const id = nextId++;
      handles.set(id, h);
      gl.activeTexture(C.TEXTURE0);
      gl.bindTexture(C.TEXTURE_2D, h);
      gl.texStorage2D(C.TEXTURE_2D, 1, GL.R8, opts.width, opts.height);
      if (opts.data) {
        gl.texSubImage2D(C.TEXTURE_2D, 0, 0, 0, opts.width, opts.height, GL.RED, GL.UNSIGNED_BYTE, opts.data);
      }
      return id;
    },
    release(texId) {
      const h = handles.get(texId);
      if (h) gl.deleteTexture(h);
      handles.delete(texId);
    },
    updateSubTexture(texId, u) {
      const h = handles.get(texId);
      gl.activeTexture(C.TEXTURE0);
      gl.bindTexture(C.TEXTURE_2D, h);
      gl.texSubImage2D(C.TEXTURE_2D, 0, u.x, u.y, u.width, u.height, GL.RED, GL.UNSIGNED_BYTE, u.data);
      return u.width * u.height;
    },
    getTextureHandle(texId) {
      return handles.get(texId) || null;
    },
  };
}

async function trackerReads() {
  return import('../../src/air-composite/gl-state-tracker.mjs');
}

test('M450 minimal custom manager: repeated registry loads keep live unit-0 binding and tracker cache in sync', async () => {
  const { readTrackedActiveTexture, readTrackedTextureBinding } = await trackerReads();
  for (const activeUnitIndex of [1, 3]) {
    const gl = createCountingGL();
    const manager = createMinimalManager(gl);
    const registry = createImageRegistry({
      textureManager: manager,
      gl,
      decodeImageBytes: async () => ({ data: new Uint8Array(4 * 4).fill(9), width: 4, height: 4 }),
    });
    const hostA = { host: 'host-A' };
    gl.activeTexture(C.TEXTURE0);
    gl.bindTexture(C.TEXTURE_2D, hostA);
    const hostActive = { host: `host-unit-${activeUnitIndex}` };
    gl.activeTexture(C.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(C.TEXTURE_2D, hostActive);
    gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
    gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);

    for (let i = 0; i < 3; i += 1) {
      const id = `img-${i}`;
      registry.registerResource(id, { mime: 'image/png', bytes: new Uint8Array([1]) });
      await registry.load(id);
      assert.equal(gl.boundByUnit.get(0), hostA, `load #${i + 1} (active ${activeUnitIndex}): live unit-0 binding is still host-A`);
      assert.equal(gl.activeUnit, activeUnitIndex, `load #${i + 1}: caller active unit restored`);
      assert.equal(gl.boundByUnit.get(activeUnitIndex), hostActive, `load #${i + 1}: caller active-unit binding preserved`);
      assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, `load #${i + 1}: UNPACK_ALIGNMENT restored`);
      assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, `load #${i + 1}: UNPACK_FLIP_Y restored`);
      assert.equal(readTrackedActiveTexture(gl), C.TEXTURE0 + activeUnitIndex, `load #${i + 1}: tracked active unit matches live GL`);
      assert.equal(readTrackedTextureBinding(gl, C.TEXTURE0), hostA, `load #${i + 1}: tracked unit-0 binding matches live GL`);
    }
    registry.releaseAll();
  }
});

test('M450 minimal custom manager: repeated resource uploader uploads keep live bindings and tracker cache in sync', async () => {
  const { readTrackedActiveTexture, readTrackedTextureBinding } = await trackerReads();
  for (const activeUnitIndex of [1, 3]) {
    const gl = createCountingGL();
    const manager = createMinimalManager(gl);
    const uploader = createImageResourceUploader({ textureManager: manager, gl });
    const hostA = { host: 'host-A' };
    gl.activeTexture(C.TEXTURE0);
    gl.bindTexture(C.TEXTURE_2D, hostA);
    const hostActive = { host: `host-unit-${activeUnitIndex}` };
    gl.activeTexture(C.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(C.TEXTURE_2D, hostActive);
    gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
    gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);

    for (let i = 0; i < 3; i += 1) {
      uploader.upload(`src-${i}`, { data: new Uint8Array(4 * 4).fill(i + 1), width: 4, height: 4 });
      assert.equal(gl.boundByUnit.get(0), hostA, `upload #${i + 1} (active ${activeUnitIndex}): live unit-0 binding is still host-A`);
      assert.equal(gl.activeUnit, activeUnitIndex, `upload #${i + 1}: caller active unit restored`);
      assert.equal(gl.boundByUnit.get(activeUnitIndex), hostActive, `upload #${i + 1}: caller active-unit binding preserved`);
      assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, `upload #${i + 1}: UNPACK_ALIGNMENT restored`);
      assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, `upload #${i + 1}: UNPACK_FLIP_Y restored`);
      assert.equal(readTrackedActiveTexture(gl), C.TEXTURE0 + activeUnitIndex, `upload #${i + 1}: tracked active unit matches live GL`);
      assert.equal(readTrackedTextureBinding(gl, C.TEXTURE0), hostA, `upload #${i + 1}: tracked unit-0 binding matches live GL`);
    }
    uploader.releaseAll();
  }
});

test('M450 minimal custom manager: repeated atlas draw-hook flushes keep live bindings and tracker cache in sync', async () => {
  const { readTrackedActiveTexture, readTrackedTextureBinding } = await trackerReads();
  for (const activeUnitIndex of [1, 3]) {
    const gl = createCountingGL();
    const manager = createMinimalManager(gl);
    const page = { width: 16, height: 16, format: 'r8', pageIndex: 0, data: new Uint8Array(256).fill(3) };
    const up = createGlyphAtlasUploader({ page, textureManager: manager, gl });
    up.flush();
    const atlasHandle = up.getTexture(0);
    assert.ok(atlasHandle);

    const hostA = { host: 'host-A' };
    gl.activeTexture(C.TEXTURE0);
    gl.bindTexture(C.TEXTURE_2D, hostA);
    const hostActive = { host: `host-unit-${activeUnitIndex}` };
    gl.activeTexture(C.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(C.TEXTURE_2D, hostActive);
    gl.pixelStorei(C.UNPACK_ALIGNMENT, 8);
    gl.pixelStorei(C.UNPACK_FLIP_Y_WEBGL, true);

    for (let i = 0; i < 3; i += 1) {
      page.data[2 * 16 + 2 + i] = 50 + i;
      up.markDirty(0, { x: 2 + i, y: 2, w: 1, h: 1 });
      gl.drawArrays(GL.TRIANGLES, 0, 3);
      assert.equal(gl.boundByUnit.get(0), hostA, `draw #${i + 1} (active ${activeUnitIndex}): draw samples host-A on unit 0`);
      assert.equal(gl.activeUnit, activeUnitIndex, `draw #${i + 1}: caller active unit restored`);
      assert.equal(gl.boundByUnit.get(activeUnitIndex), hostActive, `draw #${i + 1}: caller active-unit binding preserved`);
      assert.equal(gl.pixelStore.get(C.UNPACK_ALIGNMENT), 8, `draw #${i + 1}: UNPACK_ALIGNMENT restored`);
      assert.equal(gl.pixelStore.get(C.UNPACK_FLIP_Y_WEBGL), true, `draw #${i + 1}: UNPACK_FLIP_Y restored`);
      assert.equal(readTrackedActiveTexture(gl), C.TEXTURE0 + activeUnitIndex, `draw #${i + 1}: tracked active unit matches live GL`);
      assert.equal(readTrackedTextureBinding(gl, C.TEXTURE0), hostA, `draw #${i + 1}: tracked unit-0 binding matches live GL`);
    }
    up.destroyAll();
  }
});
