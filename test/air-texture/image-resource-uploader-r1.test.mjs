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

test('explicit upload survives an unrelated dirty batch on a real VirtualDocument', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const image = { native: 'explicit' };
  const resource = uploader.upload('explicit.png', { image, width: 16, height: 16 });
  assert.equal(tm.getStats().textures, 1);
  assert.equal(uploader.resourceMap.size, 1);

  const div = doc.createElement('div');
  div.setAttribute('data-x', '1');
  doc.flushDirtyBatch();

  assert.equal(tm.getStats().textures, 1, 'explicit texture must not be pruned by an unrelated dirty batch');
  assert.equal(uploader.resourceMap.get('explicit.png'), resource);
  assert.equal(gl.callsTo('deleteTexture').length, 0);
});

test('explicit upload survives a dirty batch when the doc exposes only getDecodedImage', () => {
  const manager = makeFakeManager();
  const cache = new Map();
  const subscribers = new Set();
  const doc = {
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    onDirtyBatch(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('a.png', { image: { native: 'a' }, width: 4, height: 4 });
  for (const cb of Array.from(subscribers)) cb([{ node: null, mask: 4 }]);

  assert.equal(manager.created.length, 1);
  assert.equal(manager.released.length, 0, 'no enumerable cache must never mass-prune');
  assert.equal(uploader.resourceMap.get('a.png'), resource);
});

test('doc-sourced entry prunes on sync once its src leaves the doc cache', () => {
  const manager = makeFakeManager();
  const cache = new Map([['a.png', decodedEntry('a.png', 1, 1)]]);
  const subscribers = new Set();
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    onDirtyBatch(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  assert.equal(uploader.has('a.png'), true);

  cache.delete('a.png');
  for (const cb of Array.from(subscribers)) cb([{ node: null, mask: 4 }]);

  assert.equal(uploader.has('a.png'), false, 'doc-sourced entries still prune when the cache loses the src');
  assert.equal(manager.released.length, 1);
});

test('invalid dims fail-closed unpublish and release the previously uploaded entry', () => {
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

  cache.set('pic.png', { image: { native: 'broken' }, width: 0, height: 10, src: 'pic.png' });
  uploader.syncFromDoc();

  assert.equal(uploader.resourceMap.has('pic.png'), false, 'broken entry must be unpublished');
  assert.equal(uploader.getError('pic.png').code, 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.equal(planImageQuads(uploader).length, 0, 'no image quad for the broken entry');
  assert.equal(manager.released.length, 1, 'stale texture released');
  assert.equal(uploader.has('pic.png'), false);
});

test('uploadFor falls back to doc getDecodedImage when getDecodedImageFor is absent', () => {
  const manager = makeFakeManager();
  const cache = new Map([['a.png', decodedEntry('a.png', 3, 3)]]);
  const doc = {
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const img = { _attrs: new Map([['src', 'a.png']]), _decodedImage: null };

  const resource = uploader.uploadFor(img);

  assert.equal(resource.src, 'a.png');
  assert.equal(resource.width, 3);
  assert.equal(manager.created.length, 1);
});

test('uploadFor falls back to doc imageCache when getDecodedImageFor is absent', () => {
  const manager = makeFakeManager();
  const cache = new Map([['a.png', decodedEntry('a.png', 3, 3)]]);
  const doc = { imageCache: cache };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const img = { _attrs: new Map([['src', 'a.png']]), _decodedImage: null };

  const resource = uploader.uploadFor(img);

  assert.equal(resource.src, 'a.png');
  assert.equal(resource.width, 3);
  assert.equal(manager.created.length, 1);
});

test('ArrayBuffer pixel data dedupes on repeated upload and sync', () => {
  const manager = makeFakeManager();
  const data = new ArrayBuffer(16);
  const entry = { width: 2, height: 2, data, src: 'a.png' };
  const cache = new Map([['a.png', entry]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const second = uploader.upload('a.png');
  const synced = uploader.syncFromDoc();

  assert.equal(second, first);
  assert.deepEqual(synced, ['a.png']);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.updates.length, 0, 'identical ArrayBuffer data must dedupe');
  assert.equal(manager.released.length, 0);
});

test('failed updateSubTexture is recorded in getError and getStats', () => {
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
  entry.data = new Uint8ClampedArray(4);

  assert.throws(() => uploader.upload('raw.png'));
  assert.ok(uploader.getError('raw.png'), 'updateSubTexture failure must be recorded');
  assert.equal(uploader.getStats().errors, 1);
});
