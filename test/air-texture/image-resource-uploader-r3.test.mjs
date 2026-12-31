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

test('loader-loaded img uploaded via uploadFor prunes after cache eviction like upload(src)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  doc._imageLoader = { load: (s) => ({ image: { native: s }, width: 12, height: 12 }) };
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const imgA = doc.createElement('img');
  imgA.setAttribute('src', 'a.png');
  const imgB = doc.createElement('img');
  imgB.setAttribute('src', 'b.png');

  assert.equal(doc.imageCache.get('a.png'), imgA._decodedImage);
  assert.equal(doc.imageCache.get('b.png'), imgB._decodedImage);

  uploader.upload('a.png');
  uploader.uploadFor(imgB);
  assert.equal(uploader.has('a.png'), true);
  assert.equal(uploader.has('b.png'), true);
  assert.equal(tm.getStats().textures, 2);

  doc.imageCache.delete('a.png');
  doc.imageCache.delete('b.png');
  const div = doc.createElement('div');
  div.setAttribute('data-z', '1');
  doc.flushDirtyBatch();

  assert.equal(uploader.has('a.png'), false, 'upload(src) entry prunes');
  assert.equal(uploader.has('b.png'), false, 'uploadFor(loader img) must also prune');
  assert.equal(uploader.resourceMap.has('b.png'), false);
  assert.equal(tm.getStats().textures, 0, 'both textures released');
  assert.equal(gl.callsTo('deleteTexture').length, 2);
  assert.equal(planImageQuadsFor(uploader, 'b.png').length, 0);
});

test('cache-hit img via setDecodedImage uploaded via uploadFor prunes after cache eviction', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  doc.setDecodedImage('hit.png', { image: { native: 'hit' }, width: 8, height: 8 });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const img = doc.createElement('img');
  img.setAttribute('src', 'hit.png');
  assert.equal(doc.imageCache.get('hit.png'), img._decodedImage);

  uploader.uploadFor(img);
  assert.equal(uploader.has('hit.png'), true);
  assert.equal(tm.getStats().textures, 1);

  doc.imageCache.delete('hit.png');
  const div = doc.createElement('div');
  div.setAttribute('data-z', '1');
  doc.flushDirtyBatch();

  assert.equal(uploader.has('hit.png'), false, 'cache-hit img entry must prune');
  assert.equal(uploader.resourceMap.has('hit.png'), false);
  assert.equal(tm.getStats().textures, 0);
  assert.equal(planImageQuadsFor(uploader, 'hit.png').length, 0);
});

test('explicit upload(src, decoded) override for a cached src survives an unrelated dirty batch', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  const cached = doc.setDecodedImage('pic.png', { image: { native: 'from-cache' }, width: 20, height: 10 });
  assert.ok(cached);
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const override = uploader.upload('pic.png', { image: { native: 'explicit-override' }, width: 64, height: 32 });
  assert.equal(override.width, 64);
  assert.equal(override.height, 32);
  assert.equal(override.image.native, 'explicit-override');
  assert.equal(uploader.resourceMap.get('pic.png'), override);

  const div = doc.createElement('div');
  div.setAttribute('data-a', '1');
  doc.flushDirtyBatch();

  assert.equal(uploader.resourceMap.get('pic.png'), override, 'dirty batch must not clobber the explicit override');
  assert.equal(uploader.resourceMap.get('pic.png').width, 64);
  assert.equal(uploader.resourceMap.get('pic.png').image.native, 'explicit-override');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(gl.callsTo('deleteTexture').length, 0);
});

test('explicit override pinned via upload(src, decoded) survives syncFromDoc while src stays cached', () => {
  const manager = makeFakeManager();
  const cache = new Map([['pic.png', { image: { native: 'from-cache' }, width: 20, height: 10, src: 'pic.png' }]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const override = uploader.upload('pic.png', { image: { native: 'explicit-override' }, width: 64, height: 32 });
  assert.deepEqual(uploader.syncFromDoc(), [], 'sync must skip the pinned explicit entry');

  assert.equal(uploader.resourceMap.get('pic.png'), override);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.released.length, 0);
});

test('node-local _decodedImage upload survives a dirty batch even after its src enters the doc cache', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const img = doc.createElement('img');
  img.setAttribute('src', 'local2.png');
  img._decodedImage = { image: { native: 'local-bytes' }, width: 16, height: 16, src: 'local2.png' };
  assert.equal(doc.imageCache.has('local2.png'), false);

  const resource = uploader.uploadFor(img);
  assert.equal(resource.image.native, 'local-bytes');

  doc.setDecodedImage('local2.png', { image: { native: 'cache-version' }, width: 4, height: 4 });

  const div = doc.createElement('div');
  div.setAttribute('data-b', '1');
  doc.flushDirtyBatch();

  assert.equal(uploader.resourceMap.get('local2.png'), resource, 'node-local upload must not be replaced by the cache version');
  assert.equal(uploader.resourceMap.get('local2.png').image.native, 'local-bytes');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(gl.callsTo('deleteTexture').length, 0);
});

test('plain-array pixel data is rejected with ERR_AIR_TEXTURE_DATA_TYPE and creates no texture', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });

  assert.throws(
    () => uploader.upload('t.png', { width: 2, height: 2, data: new Array(16).fill(128) }),
    (err) => err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.equal(uploader.getError('t.png').code, 'ERR_AIR_TEXTURE_DATA_TYPE');
  assert.equal(tm.getStats().textures, 0);
  assert.equal(uploader.resourceMap.has('t.png'), false);
});

test('string pixel data is rejected with ERR_AIR_TEXTURE_DATA_TYPE and creates no texture', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });

  assert.throws(
    () => uploader.upload('t.png', { width: 2, height: 2, data: '0123456789abcdef' }),
    (err) => err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.equal(uploader.getError('t.png').code, 'ERR_AIR_TEXTURE_DATA_TYPE');
  assert.equal(tm.getStats().textures, 0);
  assert.equal(uploader.resourceMap.has('t.png'), false);
});

test('numeric pixel data is rejected with ERR_AIR_TEXTURE_DATA_TYPE and creates no texture', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });

  assert.throws(
    () => uploader.upload('t.png', { width: 2, height: 2, data: 12345 }),
    (err) => err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.equal(uploader.getError('t.png').code, 'ERR_AIR_TEXTURE_DATA_TYPE');
  assert.equal(tm.getStats().textures, 0);
  assert.equal(uploader.resourceMap.has('t.png'), false);
});

test('in-place pixel update with non-binary data fails recorded instead of uploading as source', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const entry = { src: 'raw.png', width: 2, height: 2, data: new Uint8ClampedArray(16) };
  const cache = new Map([['raw.png', entry]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('raw.png');
  assert.equal(tm.getStats().textures, 1);

  entry.data = new Array(16).fill(7);
  assert.throws(
    () => uploader.upload('raw.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.ok(uploader.getError('raw.png'), 'in-place update failure must be recorded');
  assert.equal(uploader.getError('raw.png').code, 'ERR_AIR_TEXTURE_DATA_TYPE');
  // P2-1 (M750 r2): a recorded uploadEntry failure fails closed — the stale
  // texture is released instead of staying published under the error.
  assert.equal(tm.getStats().textures, 0, 'failed in-place update releases the stale texture');
  assert.equal(uploader.has('raw.png'), false);
  assert.equal(uploader.resourceMap.has('raw.png'), false);
});
