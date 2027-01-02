// M934: pixelated NEAREST sampling, texParameteri param cache, bounded
// atlas-alloc failure. Pure-Node mock-GL tests (helpers.mjs recording GL).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { GL, createMockGL as createBaseMockGL } from './helpers.mjs';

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

function texParamsForHandle(gl, handle) {
  // texParameteri writes to whichever texture is bound on the active unit
  // (mock records params on the bound handle); read the issued calls that
  // targeted this handle by scanning binds in order is fragile, so the mock
  // already stores params on the handle: handle.params[pname] = value.
  return handle.params;
}

function filterCalls(gl) {
  return gl.callsTo('texParameteri').filter(
    (c) => c.args[1] === GL.TEXTURE_MIN_FILTER || c.args[1] === GL.TEXTURE_MAG_FILTER,
  );
}

test('sampling nearest hint selects NEAREST for BOTH MAG and MIN on that texture', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, sampling: 'nearest' });
  const handle = tm.getTextureHandle(texId);
  assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  // initial issue is exactly 4 params (MIN, MAG, WRAP_S, WRAP_T), all once
  assert.equal(gl.callsTo('texParameteri').length, 4);
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 4);
  assert.equal(tm.getTextureInfo(texId).sampling, 'nearest');
  assert.equal(tm.getTextureInfo(texId).filter, 'nearest');
});

test('imageRendering pixelated / crisp-edges keywords select NEAREST for both filters', () => {
  for (const keyword of ['pixelated', 'crisp-edges']) {
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const texId = tm.createTexture({ width: 2, height: 2, imageRendering: keyword });
    const handle = tm.getTextureHandle(texId);
    assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST, keyword);
    assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST, keyword);
    assert.equal(tm.getTextureInfo(texId).sampling, 'nearest', keyword);
  }
});

test('default images keep LINEAR, and glyph/font atlas shape keeps LINEAR', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  // plain image texture: no hint -> existing linear default
  const img = tm.createTexture({ width: 4, height: 4 });
  const imgHandle = tm.getTextureHandle(img);
  assert.equal(imgHandle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(imgHandle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(tm.getTextureInfo(img).sampling, 'linear');
  // glyph atlas shape: r8/rgba format + explicit linear + clamp (the
  // assembly texture-pipeline glyph-page creation) must stay LINEAR
  const atlas = tm.createTexture({ width: 64, height: 64, format: 'r8', filter: 'linear', wrap: 'clamp' });
  const atlasHandle = tm.getTextureHandle(atlas);
  assert.equal(atlasHandle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR, 'glyph atlas MAG stays LINEAR');
  assert.equal(atlasHandle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR, 'glyph atlas MIN stays LINEAR');
  // explicit linear hints never downgrade an explicit nearest filter, and
  // an explicit 'linear' sampling hint without filter stays linear
  const smooth = tm.createTexture({ width: 2, height: 2, sampling: 'linear' });
  assert.equal(tm.getTextureHandle(smooth).params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  const nearestKept = tm.createTexture({ width: 2, height: 2, filter: 'nearest', sampling: 'linear' });
  assert.equal(tm.getTextureHandle(nearestKept).params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
});

test('redundant re-bind / re-apply with unchanged params issues zero new texParameteri', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, sampling: 'nearest' });
  const issuedAfterCreate = tm.getCumulativeStats().texParameteriIssued;
  assert.equal(issuedAfterCreate, 4);

  // re-apply through the cached path: no new texParameteri calls
  const first = tm.applyTextureParams(texId);
  assert.equal(first.issued, 0);
  assert.equal(first.suppressed, 4);
  assert.equal(tm.getCumulativeStats().texParameteriIssued, issuedAfterCreate);
  assert.equal(tm.getCumulativeStats().texParameteriSuppressed, 4);

  // plain bindTexture re-binds issue no texParameteri either
  tm.bindTexture(texId);
  tm.bindTexture(texId);
  assert.equal(gl.callsTo('texParameteri').length, issuedAfterCreate);

  // second re-apply still fully suppressed
  const second = tm.applyTextureParams(texId);
  assert.equal(second.issued, 0);
  assert.equal(tm.getCumulativeStats().texParameteriIssued, issuedAfterCreate);
  assert.equal(tm.getCumulativeStats().texParameteriSuppressed, 8);
});

test('param cache is per-texture: applying one texture never leaks params onto another', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const near = tm.createTexture({ width: 2, height: 2, sampling: 'nearest' });
  const lin = tm.createTexture({ width: 2, height: 2 });
  const nearHandle = tm.getTextureHandle(near);
  const linHandle = tm.getTextureHandle(lin);
  assert.equal(nearHandle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(linHandle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);

  // re-applying the linear texture binds IT on unit 0 before setting params
  // (suppressed here), and must not touch the nearest texture's params.
  tm.applyTextureParams(lin);
  assert.equal(nearHandle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(nearHandle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  tm.applyTextureParams(near);
  assert.equal(linHandle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(linHandle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
});

test('context loss resets the param cache so re-apply re-issues the full set', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, sampling: 'nearest' });
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 4);
  // cached: nothing re-issues
  assert.equal(tm.applyTextureParams(texId).issued, 0);

  tm.onContextLost();
  const after = tm.applyTextureParams(texId);
  assert.equal(after.issued, 4, 'restored context re-issues MIN/MAG/WRAP_S/WRAP_T');
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 8);
  // and the cache is warm again afterwards
  assert.equal(tm.applyTextureParams(texId).issued, 0);
});

test('invalidateBindCache also resets the param cache (context-restore boundary)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 2, height: 2 });
  assert.equal(tm.applyTextureParams(texId).issued, 0);
  tm.invalidateBindCache();
  assert.equal(tm.applyTextureParams(texId).issued, 4);
});

test('texture delete/recreate invalidates: a recreated keyed texture re-issues params', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const first = tm.createTexture({ key: 'icon', width: 2, height: 2, sampling: 'nearest' });
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 4);
  tm.release(first);
  const second = tm.createTexture({ key: 'icon', width: 2, height: 2, sampling: 'nearest' });
  assert.notEqual(second, first);
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 8, 'fresh handle starts with empty param cache');
  assert.equal(tm.getTextureHandle(second).params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
});

test('keyed dedupe: same effective filter hits, hint flip is a key mismatch', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ key: 'spr', width: 2, height: 2, sampling: 'nearest' });
  const b = tm.createTexture({ key: 'spr', width: 2, height: 2, filter: 'nearest' });
  assert.equal(a, b, 'same effective nearest filter dedupes');
  assert.equal(tm.getTextureInfo(a).refCount, 2);
  assert.throws(
    () => tm.createTexture({ key: 'spr', width: 2, height: 2, filter: 'linear' }),
    /sampling|filter/,
  );
  assert.equal(tm.getTextureInfo(a).refCount, 2, 'failed dedupe never bumps refcount');
});

test('applyTextureParams on an unknown texture throws the documented lookup error', () => {
  const tm = createTextureManager({ gl: createMockGL() });
  assert.throws(() => tm.applyTextureParams(999), /unknown texture/);
  assert.throws(() => tm.applyTextureParams(null), /unknown texture/);
});

test('pathological sampling hints: garbage degrades to linear; hostile getter fails closed with typed cause', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  // garbage hint values degrade to the default filter instead of throwing
  const g = tm.createTexture({ width: 2, height: 2, sampling: 'banana' });
  assert.equal(tm.getTextureInfo(g).sampling, 'linear');
  const h = tm.createTexture({ width: 2, height: 2, imageRendering: 42 });
  assert.equal(tm.getTextureInfo(h).sampling, 'linear');
  // ADR-037: hostile option getter fails closed with typed code and cause,
  // never degrading to a silent linear fallback texture.
  const hostileOpts = { width: 2, height: 2 };
  Object.defineProperty(hostileOpts, 'sampling', {
    get() { throw new Error('hostile getter'); },
  });
  const beforeCount = tm.getStats().textures;
  assert.throws(
    () => tm.createTexture(hostileOpts),
    (err) => err
      && err.code === 'ERR_AIR_TEXTURE_OPTION_READ'
      && err.message.includes('sampling read failed')
      && err.cause instanceof Error
      && err.cause.message === 'hostile getter',
  );
  assert.equal(tm.getStats().textures, beforeCount, 'no texture allocated on hostile option read failure');
});

test('uploader: pixelated decoded entry gets NEAREST both filters; default entry stays LINEAR', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = {
    imageCache: new Map(),
    getDecodedImage(src) { return this.imageCache.get(src) || null; },
  };
  const up = createImageResourceUploader({ textureManager: tm, doc });
  doc.imageCache.set('pix.png', {
    image: { native: 'pix' }, width: 4, height: 4, src: 'pix.png',
    imageRendering: 'pixelated', sampling: 'nearest', filter: 'nearest',
  });
  doc.imageCache.set('plain.png', { image: { native: 'plain' }, width: 4, height: 4, src: 'plain.png' });

  const pixRes = up.upload('pix.png');
  assert.equal(pixRes.sampling, 'nearest');
  assert.equal(pixRes.filter, 'nearest');
  assert.equal(pixRes.imageRendering, 'pixelated');
  const pixHandle = tm.getTextureHandle(up.getEntry('pix.png').texId);
  assert.equal(pixHandle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(pixHandle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);

  const plainRes = up.upload('plain.png');
  assert.equal(plainRes.sampling, 'linear');
  assert.equal(plainRes.imageRendering, 'auto');
  const plainHandle = tm.getTextureHandle(up.getEntry('plain.png').texId);
  assert.equal(plainHandle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(plainHandle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
});

test('uploader: hint flip re-creates the texture instead of dedupe-hitting the LINEAR one', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = {
    imageCache: new Map(),
    getDecodedImage(src) { return this.imageCache.get(src) || null; },
  };
  const up = createImageResourceUploader({ textureManager: tm, doc });
  const entry = { image: { native: 'x' }, width: 2, height: 2, src: 'x.png' };
  doc.imageCache.set('x.png', entry);
  const first = up.upload('x.png');
  const firstTexId = up.getEntry('x.png').texId;
  assert.equal(tm.getTextureHandle(firstTexId).params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);

  // same entry object, hint flipped on: fingerprint must miss and recreate
  entry.imageRendering = 'pixelated';
  entry.sampling = 'nearest';
  const second = up.upload('x.png');
  const secondTexId = up.getEntry('x.png').texId;
  assert.notEqual(secondTexId, firstTexId, 'hint flip recreates the texture');
  assert.equal(tm.getTextureHandle(secondTexId).params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(tm.getTextureHandle(secondTexId).params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(second.sampling, 'nearest');
  assert.equal(first.sampling, 'linear', 'previously published frozen snapshot keeps its values');
});

test('image registry: decoded pixelated hint forwards NEAREST; plain entry stays LINEAR', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({ textureManager: tm });
  registry.registerResource('pix', { source: { native: 'p' }, width: 4, height: 4, sampling: 'nearest', imageRendering: 'pixelated' });
  registry.registerResource('plain', { source: { native: 'q' }, width: 4, height: 4 });
  const pixId = await registry.load('pix');
  const plainId = await registry.load('plain');
  assert.equal(tm.getTextureHandle(pixId).params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(tm.getTextureHandle(pixId).params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(tm.getTextureHandle(plainId).params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(tm.getTextureHandle(plainId).params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);

  // decoded-result hint (entry itself carries none)
  const registry2 = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({
      image: { native: 'd' }, width: 2, height: 2, sampling: 'nearest', imageRendering: 'crisp-edges',
    }),
  });
  registry2.registerResource('dec', { bytes: new Uint8Array([1]), mime: 'image/png' });
  const decId = await registry2.load('dec');
  assert.equal(tm.getTextureHandle(decId).params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
});

test('glyph page: oversized bitmap fails gracefully (null, reason=counter, never throws)', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  const first = page.alloc({ width: 4, height: 4 });
  assert.deepEqual(first, { x: 1, y: 1 });
  page.blit({ x: first.x, y: first.y, width: 4, height: 4, data: new Uint8Array(16).fill(0xAB) });

  // oversized: wider than the usable page (16 - 2*padding=14)
  let result;
  assert.doesNotThrow(() => { result = page.alloc({ width: 20, height: 2 }); });
  assert.equal(result, null);
  let stats = page.getStats();
  assert.equal(stats.failedAllocs, 1);
  assert.equal(stats.oversizedAllocs, 1);
  assert.equal(stats.fullAllocs, 0);
  assert.equal(stats.skippedAllocs, 1);
  assert.equal(stats.lastFailureReason, 'oversized');
  assert.deepEqual(stats.lastFailureSize, { width: 20, height: 2 });

  // neighboring packed slot + buffer untouched by the failed alloc
  const pixels = page.getPixels();
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      assert.equal(pixels[(1 + row) * 16 + (1 + col)], 0xAB, 'neighbor glyph bytes intact');
    }
  }
  // cursor unmoved: the next fits-in-row alloc lands right after the first
  const next = page.alloc({ width: 4, height: 4 });
  assert.deepEqual(next, { x: 6, y: 1 }, 'failed alloc did not advance the shelf cursor');
  // success clears the sticky reason (counters stay cumulative)
  stats = page.getStats();
  assert.equal(stats.lastFailureReason, null);
  assert.equal(stats.failedAllocs, 1);
});

test('glyph page: atlas-full failure is bounded, counted as full, and preserves packed neighbors', () => {
  const page = createGlyphPageAllocator({ width: 8, height: 8, format: 'r8' });
  // usable area with padding 1: 6x6 starting at (1,1)
  const a = page.alloc({ width: 6, height: 6 });
  assert.deepEqual(a, { x: 1, y: 1 });
  page.blit({ x: a.x, y: a.y, width: 6, height: 6, data: new Uint8Array(36).fill(0xCD) });

  let result;
  assert.doesNotThrow(() => { result = page.alloc({ width: 2, height: 2 }); });
  assert.equal(result, null, 'full page returns null instead of throwing');
  const stats = page.getStats();
  assert.equal(stats.failedAllocs, 1);
  assert.equal(stats.fullAllocs, 1);
  assert.equal(stats.oversizedAllocs, 0);
  assert.equal(stats.lastFailureReason, 'full');
  assert.equal(stats.allocated, 1);
  // buffer intact
  for (let i = 0; i < 36; i += 1) {
    const x = 1 + (i % 6);
    const y = 1 + Math.floor(i / 6);
    assert.equal(page.getPixels()[y * 8 + x], 0xCD);
  }
  // repeated failures keep counting without throwing or moving the cursor
  assert.equal(page.alloc({ width: 1, height: 1 }), null);
  assert.equal(page.getStats().failedAllocs, 2);
  assert.equal(page.getStats().fullAllocs, 2);
});

test('glyph page: clear() resets the M934 failure counters and reason', () => {
  const page = createGlyphPageAllocator({ width: 4, height: 4, format: 'r8' });
  assert.equal(page.alloc({ width: 9, height: 9 }), null);
  const before = page.getStats();
  assert.equal(before.oversizedAllocs, 1);
  assert.equal(before.lastFailureReason, 'oversized');
  page.clear();
  const after = page.getStats();
  assert.equal(after.failedAllocs, 0);
  assert.equal(after.oversizedAllocs, 0);
  assert.equal(after.fullAllocs, 0);
  assert.equal(after.skippedAllocs, 0);
  assert.equal(after.lastFailureReason, null);
  assert.equal(after.lastFailureSize, null);
});
