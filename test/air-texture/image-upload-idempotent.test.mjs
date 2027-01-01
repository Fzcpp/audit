// M565: image texture upload idempotency across unchanged frames.
// Menu/card games hold several static image textures (clash card art, sheep
// icons, ...). Once uploaded, every later frame must reuse the existing
// texture: zero texImage2D/texSubImage2D/createTexture/bindTexture churn while
// the decoded content is unchanged, including when the caller or doc layer
// hands over a fresh decoded descriptor object each frame.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader, IMAGE_PAGE_BASE } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

const FRAME_COUNT = 60;
const IMAGE_COUNT = 8;
const WIDTH = 16;
const HEIGHT = 16;

function makeSrcs() {
  return Array.from({ length: IMAGE_COUNT }, (_, i) => `card-${i}.png`);
}

function glUploadCounts(gl) {
  return {
    createTexture: gl.callsTo('createTexture').length,
    texStorage2D: gl.callsTo('texStorage2D').length,
    texImage2D: gl.callsTo('texImage2D').length,
    texSubImage2D: gl.callsTo('texSubImage2D').length,
    bindTexture: gl.callsTo('bindTexture').length,
    deleteTexture: gl.callsTo('deleteTexture').length,
  };
}

function uploadCountDelta(before, after) {
  const delta = {};
  for (const key of Object.keys(before)) delta[key] = after[key] - before[key];
  return delta;
}

const ZERO_GL_DELTA = Object.freeze({
  createTexture: 0,
  texStorage2D: 0,
  texImage2D: 0,
  texSubImage2D: 0,
  bindTexture: 0,
  deleteTexture: 0,
});

function makeFreshWrapperDoc(srcs) {
  const cache = new Map();
  for (const src of srcs) {
    cache.set(src, {
      image: { native: src },
      width: WIDTH,
      height: HEIGHT,
      src,
      version: 1,
    });
  }
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const stored = cache.get(String(src));
      if (!stored) return null;
      // Fresh descriptor object on every read: same src/URL, same image
      // handle, same dimensions, same version.
      return {
        image: stored.image,
        width: stored.width,
        height: stored.height,
        src: stored.src,
        version: stored.version,
      };
    },
    getDecodedImageFor(img) {
      if (!img || typeof img !== 'object') return null;
      if (typeof img.src === 'string' && img.src !== '') return doc.getDecodedImage(img.src);
      return null;
    },
  };
  return { doc, cache };
}

test('60 frames of sync + uploadFor over 8 static images upload each image once and reuse textures', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const srcs = makeSrcs();
  const { doc } = makeFreshWrapperDoc(srcs);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });
  const imgs = srcs.map((src) => ({ src }));

  uploader.syncFromDoc();
  for (const img of imgs) uploader.uploadFor(img);

  const baseline = glUploadCounts(gl);
  assert.equal(baseline.createTexture, IMAGE_COUNT, 'frame 1 creates one texture per image');
  assert.equal(baseline.texStorage2D, IMAGE_COUNT, 'frame 1 allocates storage once per image');
  assert.equal(baseline.texSubImage2D, IMAGE_COUNT, 'frame 1 uploads each image once');
  assert.equal(baseline.texImage2D, 0, 'upload path uses texStorage2D + texSubImage2D');
  assert.equal(uploader.getStats().uploads, IMAGE_COUNT);

  const resources = srcs.map((src) => uploader.resourceMap.get(src));
  const handles = srcs.map((src) => uploader.getTextureHandle(src));

  for (let frame = 2; frame <= FRAME_COUNT; frame += 1) {
    uploader.syncFromDoc();
    for (const img of imgs) uploader.uploadFor(img);

    const delta = uploadCountDelta(baseline, glUploadCounts(gl));
    assert.deepEqual(
      delta,
      ZERO_GL_DELTA,
      `frame ${frame} must not re-upload or re-bind unchanged images: ${JSON.stringify(delta)}`,
    );
    for (let i = 0; i < IMAGE_COUNT; i += 1) {
      assert.equal(uploader.resourceMap.get(srcs[i]), resources[i], `frame ${frame}: ${srcs[i]} reuses its frozen snapshot`);
      assert.equal(uploader.getTextureHandle(srcs[i]), handles[i], `frame ${frame}: ${srcs[i]} reuses its texture handle`);
    }
  }

  assert.equal(uploader.getStats().uploads, IMAGE_COUNT, 'cumulative uploads stay at one per image');
  assert.ok(uploader.getStats().dedupeHits > 0, 'later frames count as dedupe hits');
  assert.equal(tm.getStats().textures, IMAGE_COUNT);
  assert.equal(uploader.getStats().bytes, IMAGE_COUNT * WIDTH * HEIGHT * 4);
  assert.equal(uploader.resourceMap.get(srcs[0]).page, IMAGE_PAGE_BASE);
});

test('replacing one image or bumping its version re-uploads only that image once', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const srcs = makeSrcs();
  const { doc, cache } = makeFreshWrapperDoc(srcs);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.syncFromDoc();
  const afterFirst = glUploadCounts(gl);
  const resourcesBefore = srcs.map((src) => uploader.resourceMap.get(src));
  const texIdsBefore = srcs.map((src) => uploader.getEntry(src).texId);

  uploader.syncFromDoc();
  assert.deepEqual(uploadCountDelta(afterFirst, glUploadCounts(gl)), ZERO_GL_DELTA, 'unchanged frame does zero GL work');

  // Replace one card's image (new image handle + version bump).
  const replacedSrc = srcs[3];
  const replacementHandle = { native: 'card-3-v2.png' };
  cache.set(replacedSrc, {
    image: replacementHandle,
    width: WIDTH,
    height: HEIGHT,
    src: replacedSrc,
    version: 2,
  });
  uploader.syncFromDoc();

  const replaceDelta = uploadCountDelta(afterFirst, glUploadCounts(gl));
  assert.equal(replaceDelta.createTexture, 1, 'only the replaced image creates a texture');
  assert.equal(replaceDelta.texStorage2D, 1, 'only the replaced image allocates storage');
  assert.equal(replaceDelta.texSubImage2D, 1, 'only the replaced image uploads pixels');
  assert.equal(replaceDelta.deleteTexture, 1, 'only the replaced image releases its old texture');
  assert.equal(uploader.getStats().uploads, IMAGE_COUNT + 1, 'exactly one new upload recorded');

  const replacedResource = uploader.resourceMap.get(replacedSrc);
  assert.notEqual(replacedResource, resourcesBefore[3], 'replaced snapshot is a fresh frozen object');
  assert.equal(replacedResource.image, replacementHandle);
  assert.equal(replacedResource.page, resourcesBefore[3].page, 'same reserved page');
  assert.notEqual(uploader.getEntry(replacedSrc).texId, texIdsBefore[3], 'fresh texture handle');
  for (let i = 0; i < IMAGE_COUNT; i += 1) {
    if (i === 3) continue;
    assert.equal(uploader.resourceMap.get(srcs[i]), resourcesBefore[i], `${srcs[i]} snapshot untouched`);
    assert.equal(uploader.getEntry(srcs[i]).texId, texIdsBefore[i], `${srcs[i]} keeps its texture`);
  }

  // Version bump on the same image handle forces exactly one re-upload too.
  const bumpedSrc = srcs[5];
  const beforeBump = glUploadCounts(gl);
  const current = cache.get(bumpedSrc);
  cache.set(bumpedSrc, {
    image: current.image,
    width: current.width,
    height: current.height,
    src: bumpedSrc,
    version: 3,
  });
  uploader.syncFromDoc();

  const bumpDelta = uploadCountDelta(beforeBump, glUploadCounts(gl));
  assert.equal(bumpDelta.createTexture, 1, 'version bump recreates exactly one texture');
  assert.equal(bumpDelta.texSubImage2D, 1, 'version bump uploads exactly once');
  assert.equal(bumpDelta.deleteTexture, 1, 'old texture released once');
  assert.equal(uploader.getStats().uploads, IMAGE_COUNT + 2);
  for (let i = 0; i < IMAGE_COUNT; i += 1) {
    if (i === 3 || i === 5) continue;
    assert.equal(uploader.getEntry(srcs[i]).texId, texIdsBefore[i], `${srcs[i]} still zero re-uploads`);
  }
});

test('per-frame explicit upload with fresh wrapper objects around stable handles dedupes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const srcs = makeSrcs();
  const handles = srcs.map((src) => ({ native: src }));
  const uploader = createImageResourceUploader({ textureManager: tm });

  for (let frame = 1; frame <= FRAME_COUNT; frame += 1) {
    for (let i = 0; i < IMAGE_COUNT; i += 1) {
      uploader.upload(srcs[i], {
        image: handles[i],
        width: WIDTH,
        height: HEIGHT,
        src: srcs[i],
        version: 1,
      });
    }
  }

  const counts = glUploadCounts(gl);
  assert.equal(counts.createTexture, IMAGE_COUNT, 'fresh wrapper objects with an unchanged handle dedupe');
  assert.equal(counts.texStorage2D, IMAGE_COUNT);
  assert.equal(counts.texSubImage2D, IMAGE_COUNT);
  assert.equal(counts.texImage2D, 0);
  assert.equal(uploader.getStats().uploads, IMAGE_COUNT);
  assert.equal(tm.getStats().textures, IMAGE_COUNT);
});

test('per-frame pixel-data upload with a fresh wrapper around the same buffer dedupes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });
  const pixels = new Uint8Array(4 * 4 * 4).fill(7);

  for (let frame = 1; frame <= FRAME_COUNT; frame += 1) {
    uploader.upload('pixels.png', { src: 'pixels.png', width: 4, height: 4, data: pixels });
  }

  const counts = glUploadCounts(gl);
  assert.equal(counts.createTexture, 1);
  assert.equal(counts.texStorage2D, 1);
  assert.equal(counts.texSubImage2D, 1, 'same pixel buffer uploads once, no per-frame updateSubTexture');
  assert.equal(uploader.getStats().uploads, 1);
});
