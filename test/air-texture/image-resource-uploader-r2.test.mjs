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

function decodedEntry(src, width, height, extra = {}) {
  return { image: { native: src }, width, height, src, ...extra };
}

function planImageQuads(uploader) {
  const img = {
    nodeId: 5,
    tagName: 'IMG',
    flags: NODE_FLAGS.IS_IMAGE,
    attributes: new Map([['src', 'pic.png']]),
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

test('upload(img) with node-local _decodedImage survives an unrelated dirty batch on a real VirtualDocument', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const img = doc.createElement('img');
  img.setAttribute('src', 'local-only.png');
  img._decodedImage = { image: { native: 'local' }, width: 16, height: 16, src: 'local-only.png' };
  assert.equal(doc.imageCache.has('local-only.png'), false, 'src must not be in the doc image cache');

  uploader.upload(img);
  assert.equal(tm.getStats().textures, 1);
  assert.equal(uploader.resourceMap.has('local-only.png'), true);

  const div = doc.createElement('div');
  div.setAttribute('data-x', '1');
  doc.flushDirtyBatch();

  assert.equal(tm.getStats().textures, 1, 'node-local texture must survive an unrelated dirty batch');
  assert.equal(uploader.resourceMap.has('local-only.png'), true);
  assert.equal(uploader.has('local-only.png'), true);
  assert.equal(gl.callsTo('deleteTexture').length, 0);
});

test('uploadFor(img) with node-local _decodedImage survives an unrelated dirty batch on a real VirtualDocument', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const img = doc.createElement('img');
  img.setAttribute('src', 'local-only.png');
  img._decodedImage = { image: { native: 'local' }, width: 16, height: 16, src: 'local-only.png' };
  assert.equal(doc.imageCache.has('local-only.png'), false, 'src must not be in the doc image cache');

  const resource = uploader.uploadFor(img);
  assert.equal(resource.src, 'local-only.png');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(uploader.resourceMap.has('local-only.png'), true);

  const div = doc.createElement('div');
  div.setAttribute('data-x', '1');
  doc.flushDirtyBatch();

  assert.equal(tm.getStats().textures, 1, 'node-local texture must survive an unrelated dirty batch');
  assert.equal(uploader.resourceMap.get('local-only.png'), resource);
  assert.equal(gl.callsTo('deleteTexture').length, 0);
});

test('Float32Array pixel data is rejected by the texture manager type check instead of byte-reinterpreted', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });

  assert.throws(
    () => uploader.upload('f.png', { width: 2, height: 2, data: new Float32Array([1.5, -2.25, 3.75, 4.5]) }),
    (err) => err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.equal(uploader.getError('f.png').code, 'ERR_AIR_TEXTURE_DATA_TYPE');
  assert.equal(tm.getStats().textures, 0, 'no texture may be created from reinterpreted float bytes');
  assert.equal(uploader.resourceMap.has('f.png'), false);
});

test('Uint16Array pixel data is rejected by the texture manager type check instead of byte-reinterpreted', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });

  assert.throws(
    () => uploader.upload('u.png', { width: 2, height: 2, data: new Uint16Array(8) }),
    (err) => err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.equal(uploader.getError('u.png').code, 'ERR_AIR_TEXTURE_DATA_TYPE');
  assert.equal(tm.getStats().textures, 0);
  assert.equal(uploader.resourceMap.has('u.png'), false);
});

test('falsy cached value under an existing imageCache key fails closed on sync', () => {
  const manager = makeFakeManager();
  const cache = new Map([['pic.png', decodedEntry('pic.png', 20, 10)]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('pic.png');
  assert.equal(uploader.resourceMap.has('pic.png'), true);
  assert.equal(planImageQuads(uploader).length, 1);
  assert.equal(manager.created.length, 1);

  cache.set('pic.png', null);
  uploader.syncFromDoc();

  assert.equal(uploader.resourceMap.has('pic.png'), false, 'stale entry must be unpublished');
  assert.equal(uploader.has('pic.png'), false);
  assert.equal(manager.released.length, 1, 'stale texture released');
  assert.equal(uploader.getError('pic.png').code, 'ERR_AIR_TEXTURE_IMAGE_MISSING');
  assert.equal(planImageQuads(uploader).length, 0, 'no image quad for the missing entry');
});

test('upload(src) after the src disappears from the doc cache fails closed', () => {
  const manager = makeFakeManager();
  const cache = new Map([['pic.png', decodedEntry('pic.png', 20, 10)]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('pic.png');
  assert.equal(uploader.resourceMap.has('pic.png'), true);
  assert.equal(planImageQuads(uploader).length, 1);

  cache.delete('pic.png');
  assert.throws(
    () => uploader.upload('pic.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING',
  );

  assert.equal(uploader.resourceMap.has('pic.png'), false, 'stale entry must be unpublished');
  assert.equal(uploader.has('pic.png'), false);
  assert.equal(manager.released.length, 1, 'stale texture released');
  assert.equal(uploader.getError('pic.png').code, 'ERR_AIR_TEXTURE_IMAGE_MISSING');
  assert.equal(planImageQuads(uploader).length, 0, 'no image quad for the missing entry');
});
