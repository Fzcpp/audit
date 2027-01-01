// M620: image texture upload cache + redundant parameter binding dedupe.
// Pure Node mock-GL counts: unchanged image descriptions upload once across
// frames (no repeated texStorage2D/texSubImage2D/texParameteri), a version or
// image-handle change re-uploads exactly once, and a context epoch change
// (manager.onContextLost()) re-uploads into the restored context without
// serving pre-loss cached state. Also pins the manager applyTextureParams
// no-op fast path (zero GL calls when every cached param already holds).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, GL } from './helpers.mjs';

const WIDTH = 8;
const HEIGHT = 8;

function makeDoc(srcs) {
  const cache = new Map();
  for (const src of srcs) {
    cache.set(src, { image: { native: src }, width: WIDTH, height: HEIGHT, src, version: 1 });
  }
  // Fresh descriptor wrapper per read around the same stable handles/version.
  return {
    imageCache: cache,
    getDecodedImage(src) {
      const e = cache.get(String(src));
      if (!e) return null;
      return { image: e.image, width: e.width, height: e.height, src: e.src, version: e.version };
    },
  };
}

function counts(gl) {
  return {
    createTexture: gl.callsTo('createTexture').length,
    texStorage2D: gl.callsTo('texStorage2D').length,
    texSubImage2D: gl.callsTo('texSubImage2D').length,
    texImage2D: gl.callsTo('texImage2D').length,
    texParameteri: gl.callsTo('texParameteri').length,
    bindTexture: gl.callsTo('bindTexture').length,
  };
}

test('unchanged images upload once across 10 frames with zero repeated GL calls', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const srcs = ['a.png', 'b.png', 'c.png'];
  const doc = makeDoc(srcs);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.syncFromDoc();
  const afterFirst = counts(gl);
  assert.equal(afterFirst.createTexture, srcs.length, 'one texture per image');
  assert.equal(afterFirst.texStorage2D, srcs.length, 'one storage allocation per image');
  assert.equal(afterFirst.texSubImage2D, srcs.length, 'one pixel upload per image');
  assert.equal(afterFirst.texParameteri, srcs.length * 4, 'four params issued once per texture');
  assert.equal(afterFirst.texImage2D, 0);
  const handles = srcs.map((s) => uploader.getTextureHandle(s));

  for (let frame = 2; frame <= 10; frame += 1) {
    uploader.syncFromDoc();
    assert.deepEqual(counts(gl), afterFirst, `frame ${frame}: no re-upload, no re-bind, no re-param`);
    assert.equal(uploader.getStats().uploads, srcs.length);
    for (const src of srcs) assert.equal(uploader.getTextureHandle(src), handles[srcs.indexOf(src)]);
  }
  assert.equal(uploader.getStats().dedupeHits, srcs.length * 9);
});

test('explicit per-frame upload with fresh wrappers around stable handles uploads once', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });
  const handle = { native: 'hero.png' };
  for (let frame = 1; frame <= 10; frame += 1) {
    uploader.upload('hero.png', { image: handle, width: WIDTH, height: HEIGHT, version: 1 });
  }
  const c = counts(gl);
  assert.equal(c.createTexture, 1);
  assert.equal(c.texStorage2D, 1);
  assert.equal(c.texSubImage2D, 1);
  assert.equal(c.texParameteri, 4);
  assert.equal(uploader.getStats().uploads, 1);
  assert.equal(tm.getStats().textures, 1);
});

test('version bump re-uploads exactly once, then stabilizes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const srcs = ['v.png'];
  const doc = makeDoc(srcs);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });
  uploader.syncFromDoc();
  const baseline = counts(gl);
  const oldTexId = uploader.getEntry('v.png').texId;

  doc.imageCache.get('v.png').version = 2;
  uploader.syncFromDoc();
  const bumped = counts(gl);
  assert.equal(bumped.createTexture - baseline.createTexture, 1, 'version bump recreates one texture');
  assert.equal(bumped.texStorage2D - baseline.texStorage2D, 1);
  assert.equal(bumped.texSubImage2D - baseline.texSubImage2D, 1);
  assert.equal(bumped.texParameteri - baseline.texParameteri, 4, 'fresh handle issues params once');
  assert.notEqual(uploader.getEntry('v.png').texId, oldTexId);
  assert.equal(uploader.getStats().uploads, 2);

  for (let i = 0; i < 5; i += 1) uploader.syncFromDoc();
  assert.deepEqual(counts(gl), bumped, 'unchanged frames after bump do zero GL work');
});

test('image handle replacement re-uploads once, unchanged frames stay silent', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const srcs = ['r.png'];
  const doc = makeDoc(srcs);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });
  uploader.syncFromDoc();
  const baseline = counts(gl);

  doc.imageCache.get('r.png').image = { native: 'r-v2.png' };
  uploader.syncFromDoc();
  const replaced = counts(gl);
  assert.equal(replaced.createTexture - baseline.createTexture, 1);
  assert.equal(replaced.texSubImage2D - baseline.texSubImage2D, 1);
  assert.equal(replaced.texParameteri - baseline.texParameteri, 4);

  uploader.syncFromDoc();
  assert.deepEqual(counts(gl), replaced);
});

test('context epoch reset: onContextLost forces one re-upload per image and never serves pre-loss cache', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  assert.equal(tm.getContextEpoch(), 0);
  const srcs = ['e1.png', 'e2.png'];
  const doc = makeDoc(srcs);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });
  uploader.syncFromDoc();
  const beforeLoss = counts(gl);
  const preHandles = srcs.map((s) => uploader.getTextureHandle(s));
  const prePages = srcs.map((s) => uploader.resourceMap.get(s).page);

  // Unchanged frame after warm cache stays at zero GL work.
  uploader.syncFromDoc();
  assert.deepEqual(counts(gl), beforeLoss);

  tm.onContextLost();
  assert.equal(tm.getContextEpoch(), 1, 'epoch bumps on context loss');
  uploader.syncFromDoc();
  const afterRestore = counts(gl);
  assert.equal(afterRestore.createTexture - beforeLoss.createTexture, srcs.length, 'fresh textures created');
  assert.equal(afterRestore.texStorage2D - beforeLoss.texStorage2D, srcs.length, 'storage re-allocated');
  assert.equal(afterRestore.texSubImage2D - beforeLoss.texSubImage2D, srcs.length, 'pixels re-uploaded');
  assert.equal(afterRestore.texParameteri - beforeLoss.texParameteri, srcs.length * 4, 'fresh handles issue params');
  for (const src of srcs) {
    const i = srcs.indexOf(src);
    assert.notEqual(uploader.getTextureHandle(src), preHandles[i], `${src} gets a new GL handle`);
    assert.equal(uploader.resourceMap.get(src).page, prePages[i], `${src} keeps its reserved page`);
  }

  // Cache is warm again for the new epoch: further frames do zero GL work,
  // and a second loss re-uploads again (never a stale hit across epochs).
  for (let i = 0; i < 3; i += 1) uploader.syncFromDoc();
  assert.deepEqual(counts(gl), afterRestore);
  tm.onContextLost();
  assert.equal(tm.getContextEpoch(), 2);
  uploader.syncFromDoc();
  const afterSecond = counts(gl);
  assert.equal(afterSecond.createTexture - afterRestore.createTexture, srcs.length);
  assert.equal(afterSecond.texSubImage2D - afterRestore.texSubImage2D, srcs.length);
});

test('pixel-data entries with an unchanged buffer stay in-place across frames, recreate after epoch reset', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });
  const pixels = new Uint8Array(4 * 4 * 4).fill(9);
  for (let frame = 1; frame <= 5; frame += 1) {
    uploader.upload('p.png', { src: 'p.png', width: 4, height: 4, data: pixels });
  }
  const first = counts(gl);
  assert.equal(first.createTexture, 1);
  assert.equal(first.texSubImage2D, 1, 'same buffer dedupes, no per-frame updateSubTexture');
  assert.equal(first.texParameteri, 4);

  tm.onContextLost();
  uploader.upload('p.png', { src: 'p.png', width: 4, height: 4, data: pixels });
  const restored = counts(gl);
  assert.equal(restored.createTexture - first.createTexture, 1, 'epoch reset recreates instead of in-place update on lost handle');
  assert.equal(restored.texSubImage2D - first.texSubImage2D, 1);
  assert.equal(restored.texParameteri - first.texParameteri, 4);
});

test('applyTextureParams no-op re-apply issues zero GL calls; context loss re-issues all four', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, sampling: 'nearest' });
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 4);
  gl.resetCalls();

  const r1 = tm.applyTextureParams(texId);
  assert.deepEqual(r1, { issued: 0, suppressed: 4 });
  assert.equal(gl.callsTo('texParameteri').length, 0, 'no redundant texParameteri');
  assert.equal(gl.callsTo('bindTexture').length, 0, 'no redundant bindTexture');
  assert.equal(gl.callsTo('activeTexture').length, 0, 'no redundant activeTexture');

  const r2 = tm.applyTextureParams(texId);
  assert.deepEqual(r2, { issued: 0, suppressed: 4 });
  assert.equal(tm.getCumulativeStats().texParameteriIssued, 4);
  assert.equal(tm.getCumulativeStats().texParameteriSuppressed, 8);

  tm.onContextLost();
  const r3 = tm.applyTextureParams(texId);
  assert.deepEqual(r3, { issued: 4, suppressed: 0 }, 'restored context re-issues MIN/MAG/WRAP_S/WRAP_T');
  assert.equal(gl.callsTo('texParameteri').length, 4);
  assert.equal(tm.getTextureHandle(texId).params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.deepEqual(tm.applyTextureParams(texId), { issued: 0, suppressed: 4 }, 'warm again after re-issue');
});

test('custom manager without getContextEpoch keeps epoch-less dedupe', () => {
  const created = [];
  const manager = {
    createTexture(opts) {
      const texId = created.length + 1;
      created.push(opts);
      return texId;
    },
    updateSubTexture() {},
    release() {},
  };
  const uploader = createImageResourceUploader({ textureManager: manager });
  const handle = { native: 'c' };
  for (let frame = 0; frame < 5; frame += 1) {
    uploader.upload('c.png', { image: handle, width: 2, height: 2, version: 1 });
  }
  assert.equal(created.length, 1, 'no epoch surface means content identity alone dedupes');
  assert.equal(uploader.getStats().uploads, 1);
});
