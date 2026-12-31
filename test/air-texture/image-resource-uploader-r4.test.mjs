import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { buildRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { NODE_FLAGS } from '../../src/air-contracts/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createMockGL } from './helpers.mjs';

function makeFakeManager() {
  let nextId = 1;
  const created = [];
  const released = [];
  const updates = [];
  return {
    created,
    released,
    updates,
    createTexture(opts) {
      const texId = nextId;
      nextId += 1;
      created.push({ texId, opts });
      return texId;
    },
    release(texId) {
      released.push(texId);
    },
    updateSubTexture(texId, opts) {
      updates.push({ texId, opts });
    },
    getTextureHandle(texId) {
      return { texId };
    },
  };
}

function planImageQuadsFor(uploader, src) {
  const img = {
    nodeId: 5,
    tagName: 'IMG',
    flags: NODE_FLAGS.IS_IMAGE,
    attributes: new Map([['src', src]]),
    childNodes: [],
  };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [img] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [img, { x: 0, y: 0, width: 32, height: 32 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: () => ({}),
    layoutOf: (n) => rects.get(n) || null,
    resourceMap: uploader.resourceMap,
    viewport: { width: 100, height: 100 },
  });
  return plan.items.filter((entry) => entry.role === 'image');
}

test('uploadFor with superseded _decodedImage uploads the current doc cache entry', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  doc.setImageLoader({
    load: () => ({ image: { native: 'v1-bytes' }, width: 20, height: 10 }),
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const img = doc.createElement('img');
  img.setAttribute('src', 'a.png');
  assert.equal(img._decodedImage.image.native, 'v1-bytes');

  const first = uploader.uploadFor(img);
  assert.equal(first.image.native, 'v1-bytes');
  assert.equal(first.width, 20);
  assert.equal(first.height, 10);

  const v2 = doc.setDecodedImage('a.png', { image: { native: 'v2-bytes' }, width: 40, height: 30 });
  assert.ok(v2);
  assert.equal(doc.getDecodedImage('a.png'), v2);
  assert.equal(doc.getDecodedImage('a.png').image.native, 'v2-bytes');
  assert.equal(img._decodedImage.image.native, 'v1-bytes', 'node keeps superseded bytes');

  const second = uploader.uploadFor(img);
  assert.equal(second.image.native, 'v2-bytes', 'doc cache entry must win over stale _decodedImage');
  assert.equal(second.width, 40);
  assert.equal(second.height, 30);
  assert.equal(uploader.resourceMap.get('a.png'), second);
  assert.equal(tm.getStats().textures, 1, 're-upload replaces the texture, no leak');
});

test('superseded uploadFor entry refreshes on dirty batch and prunes after cache eviction', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  doc.setImageLoader({
    load: () => ({ image: { native: 'v1-bytes' }, width: 20, height: 10 }),
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const img = doc.createElement('img');
  img.setAttribute('src', 'a.png');
  uploader.uploadFor(img);
  assert.equal(uploader.resourceMap.get('a.png').image.native, 'v1-bytes');

  doc.setDecodedImage('a.png', { image: { native: 'v2-bytes' }, width: 40, height: 30 });
  uploader.uploadFor(img);
  assert.equal(uploader.resourceMap.get('a.png').image.native, 'v2-bytes');
  assert.equal(uploader.resourceMap.get('a.png').width, 40);

  const div = doc.createElement('div');
  div.setAttribute('data-x', '1');
  doc.flushDirtyBatch();

  assert.equal(uploader.resourceMap.get('a.png').image.native, 'v2-bytes', 'dirty batch keeps doc entry in sync');
  assert.equal(uploader.resourceMap.get('a.png').width, 40);
  assert.equal(tm.getStats().textures, 1);

  doc.imageCache.delete('a.png');
  const div2 = doc.createElement('div');
  div2.setAttribute('data-y', '1');
  doc.flushDirtyBatch();

  assert.equal(uploader.has('a.png'), false, 'evicted doc entry must prune');
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.equal(tm.getStats().textures, 0, 'texture released on eviction prune');
  assert.equal(gl.callsTo('deleteTexture').length, 2, 'v1 and v2 textures both released');
  assert.equal(planImageQuadsFor(uploader, 'a.png').length, 0, 'no image quad after eviction');
});

test('uploadFor on a fake doc with mismatched _decodedImage uploads the doc cache entry', () => {
  const manager = makeFakeManager();
  const cacheEntry = { image: { native: 'cache-bytes' }, width: 40, height: 30, src: 'a.png' };
  const cache = new Map([['a.png', cacheEntry]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    getDecodedImageFor(img) {
      if (img && img._decodedImage) return img._decodedImage;
      return null;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const img = {
    _attrs: new Map([['src', 'a.png']]),
    _decodedImage: { image: { native: 'stale-bytes' }, width: 20, height: 10, src: 'a.png' },
  };

  const resource = uploader.uploadFor(img);
  assert.equal(resource.image.native, 'cache-bytes');
  assert.equal(resource.width, 40);
  assert.equal(resource.height, 30);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.created[0].opts.source.native, 'cache-bytes');

  cache.delete('a.png');
  uploader.syncFromDoc();
  assert.equal(uploader.has('a.png'), false, 'doc-sourced mismatch entry prunes after eviction');
  assert.equal(manager.released.length, 1);
});

test('uploadFor without a doc uploads the node-local _decodedImage', () => {
  const manager = makeFakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager });
  const img = {
    src: 'node-local.png',
    _decodedImage: { image: { native: 'local' }, width: 16, height: 16, src: 'node-local.png' },
  };

  const resource = uploader.uploadFor(img);
  assert.equal(resource.src, 'node-local.png');
  assert.equal(resource.width, 16);
  assert.equal(resource.height, 16);
  assert.equal(resource.image.native, 'local');
  assert.equal(resource.page, 65536);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.created[0].opts.source.native, 'local');
  assert.equal(uploader.has('node-local.png'), true);
});

test('upload(img) without a doc uploads the node-local _decodedImage', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });
  const img = {
    src: 'node-local.png',
    _decodedImage: { image: { native: 'local' }, width: 16, height: 16, src: 'node-local.png' },
  };

  const resource = uploader.upload(img);
  assert.equal(resource.src, 'node-local.png');
  assert.equal(resource.image.native, 'local');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(uploader.resourceMap.get('node-local.png'), resource);
});

test('uploadFor without a doc and without _decodedImage still fails closed', () => {
  const manager = makeFakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager });
  const img = { src: 'missing.png' };

  assert.throws(
    () => uploader.uploadFor(img),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING',
  );
  assert.equal(uploader.getError('missing.png').code, 'ERR_AIR_TEXTURE_IMAGE_MISSING');
  assert.equal(manager.created.length, 0);
  assert.equal(uploader.resourceMap.has('missing.png'), false);
});
