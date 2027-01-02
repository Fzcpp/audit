import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader, IMAGE_PAGE_BASE } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { readFileSync } from 'node:fs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { NODE_FLAGS } from '../../src/air-contracts/abi.mjs';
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

function makeFakeDoc(initial = {}) {
  const cache = new Map(Object.entries(initial));
  const subscribers = new Set();
  return {
    imageCache: cache,
    _imageCache: cache,
    cache,
    subscribers,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    getDecodedImageFor(img) {
      if (img && img._decodedImage) return img._decodedImage;
      const src = img && img._attrs && typeof img._attrs.get === 'function' ? img._attrs.get('src') : undefined;
      if (src === undefined || src === null) return null;
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    onDirtyBatch(cb) {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
    fireDirty() {
      for (const cb of Array.from(subscribers)) cb([{ node: null, mask: 4 }]);
    },
  };
}

function decodedEntry(src, width, height, extra = {}) {
  return { image: { native: src }, width, height, src, ...extra };
}

test('upload by src from doc cache creates an RGBA8 texture and publishes page 65536', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const entry = decodedEntry('hero.png', 4, 2);
  const doc = makeFakeDoc({ 'hero.png': entry });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const resource = uploader.upload('hero.png');

  assert.equal(resource.page, IMAGE_PAGE_BASE);
  assert.equal(resource.textureRef, IMAGE_PAGE_BASE);
  assert.equal(resource.src, 'hero.png');
  assert.equal(resource.resourceId, 'hero.png');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(tm.getStats().uploadBytes, 4 * 2 * 4);
  assert.equal(uploader.resourceMap.get('hero.png'), resource);
  assert.equal(uploader.get('hero.png'), resource);
  assert.equal(uploader.has('hero.png'), true);
});

test('published resourceMap entry has the full render-plan compatible shape and is frozen', () => {
  const manager = makeFakeManager();
  const image = { native: 'face' };
  const entry = { image, width: 8, height: 6, src: 'face.png' };
  const doc = makeFakeDoc({ 'face.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('face.png');

  assert.deepEqual(Object.keys(resource).sort(), [
    'filter', 'height', 'image', 'imageRendering', 'naturalHeight', 'naturalWidth', 'page', 'resourceId', 'sampling', 'src', 'textureRef', 'width',
  ]);
  assert.equal(resource.sampling, 'linear', 'no-hint entry publishes the linear default (M934)');
  assert.equal(resource.filter, 'linear');
  assert.equal(resource.imageRendering, 'auto');
  assert.equal(resource.image, image);
  assert.equal(resource.width, 8);
  assert.equal(resource.height, 6);
  assert.equal(resource.naturalWidth, 8);
  assert.equal(resource.naturalHeight, 6);
  assert.equal(Object.isFrozen(resource), true);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.created[0].opts.format, 'rgba8');
  assert.equal(manager.created[0].opts.source, image);
  assert.equal(manager.created[0].opts.width, 8);
  assert.equal(manager.created[0].opts.height, 6);
});

test('duplicate upload of the same cached entry is deduped to one texture', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const second = uploader.upload('a.png');
  const third = uploader.register('a.png');

  assert.equal(second, first);
  assert.equal(third, first);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.released.length, 0);
});

test('distinct srcs receive sequential reserved pages starting at 65536', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.equal(uploader.upload('a.png').page, 65536);
  assert.equal(uploader.upload('b.png').page, 65537);
  assert.equal(uploader.upload('c.png').page, 65538);
  assert.deepEqual(uploader.getStats().pages, [65536, 65537, 65538]);
});

test('startPage option overrides the reserved page base', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, startPage: 70000 });

  assert.equal(uploader.upload('a.png').page, 70000);
  assert.equal(uploader.upload('a.png').textureRef, 70000);
});

test('imagePageBase alias overrides the reserved page base', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, imagePageBase: 8000 });

  assert.equal(uploader.upload('a.png').page, 8000);
});

test('uploadFor uploads an img node through its _decodedImage entry', () => {
  const manager = makeFakeManager();
  const entry = decodedEntry('node.png', 3, 3);
  const img = { _attrs: new Map([['src', 'node.png']]), _decodedImage: entry };
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.uploadFor(img);

  assert.equal(resource.src, 'node.png');
  assert.equal(resource.page, 65536);
  assert.equal(manager.created.length, 1);
});

test('uploadFor falls back to doc getDecodedImageFor by src attribute', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'by-src.png': decodedEntry('by-src.png', 5, 4) });
  const img = { _attrs: new Map([['src', 'by-src.png']]), _decodedImage: null };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.uploadFor(img);

  assert.equal(resource.src, 'by-src.png');
  assert.equal(resource.width, 5);
  assert.equal(resource.height, 4);
});

test('an entry without an image handle uploads itself as the source', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const entry = { width: 4, height: 2, src: 'self.png' };
  const doc = makeFakeDoc({ 'self.png': entry });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const resource = uploader.upload('self.png');

  assert.equal(resource.image, entry);
  assert.equal(tm.getStats().textures, 1);
});

test('dimensions fall back to naturalWidth/naturalHeight', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'nat.png': { image: { native: 1 }, naturalWidth: 7, naturalHeight: 9, src: 'nat.png' } });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('nat.png');

  assert.equal(resource.width, 7);
  assert.equal(resource.height, 9);
  assert.equal(manager.created[0].opts.width, 7);
  assert.equal(manager.created[0].opts.height, 9);
});

test('swapping the cached entry re-uploads on the same page and releases the old texture', () => {
  const manager = makeFakeManager();
  const first = decodedEntry('swap.png', 2, 2);
  const doc = makeFakeDoc({ 'swap.png': first });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const before = uploader.upload('swap.png');
  const firstTexId = uploader.getEntry('swap.png').texId;

  doc.cache.set('swap.png', decodedEntry('swap.png', 6, 6));
  const after = uploader.upload('swap.png');

  assert.notEqual(after, before);
  assert.equal(after.page, before.page);
  assert.equal(after.width, 6);
  assert.equal(manager.created.length, 2);
  assert.deepEqual(manager.released, [firstTexId]);
  assert.equal(before.width, 2, 'previously published snapshot is untouched');
  assert.equal(uploader.resourceMap.get('swap.png'), after);
});

test('bumping the entry version field forces a re-upload of the same entry object', () => {
  const manager = makeFakeManager();
  const entry = decodedEntry('ver.png', 2, 2, { version: 1 });
  const doc = makeFakeDoc({ 'ver.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('ver.png');
  entry.version = 2;
  const resource = uploader.upload('ver.png');

  assert.equal(manager.created.length, 2);
  assert.equal(resource.page, 65536);
});

test('replacing the image handle on the same entry object forces a re-upload', () => {
  const manager = makeFakeManager();
  const entry = decodedEntry('handle.png', 2, 2);
  const doc = makeFakeDoc({ 'handle.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('handle.png');
  const replacement = { native: 'fresh' };
  entry.image = replacement;
  const resource = uploader.upload('handle.png');

  assert.equal(resource.image, replacement);
  assert.equal(manager.created.length, 2);
  assert.equal(manager.created[1].opts.source, replacement);
});

test('changing dimensions on the same entry object forces a re-upload', () => {
  const manager = makeFakeManager();
  const entry = decodedEntry('dims.png', 2, 2);
  const doc = makeFakeDoc({ 'dims.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('dims.png');
  entry.width = 8;
  entry.height = 3;
  const resource = uploader.upload('dims.png');

  assert.equal(resource.width, 8);
  assert.equal(resource.height, 3);
  assert.equal(manager.created.length, 2);
  assert.equal(manager.created[1].opts.width, 8);
});

test('pixel data entries upload as data and identical re-uploads are deduped', () => {
  const manager = makeFakeManager();
  const entry = { src: 'raw.png', width: 2, height: 2, data: new Uint8ClampedArray(16) };
  const doc = makeFakeDoc({ 'raw.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('raw.png');
  const second = uploader.upload('raw.png');

  assert.equal(second, first);
  assert.equal(manager.created.length, 1);
  assert.equal(manager.created[0].opts.data.byteLength, 16);
  assert.equal(manager.updates.length, 0);
});

test('changed pixel data re-uploads in place via updateSubTexture keeping the texture', () => {
  const manager = makeFakeManager();
  const entry = { src: 'raw.png', width: 2, height: 2, data: new Uint8ClampedArray(16) };
  const doc = makeFakeDoc({ 'raw.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const before = uploader.upload('raw.png');
  const texId = uploader.getEntry('raw.png').texId;
  entry.data = new Uint8ClampedArray(16).fill(255);
  const after = uploader.upload('raw.png');

  assert.notEqual(after, before);
  assert.equal(after.page, before.page);
  assert.equal(manager.created.length, 1, 'no new texture churned');
  assert.equal(manager.updates.length, 1);
  assert.equal(manager.updates[0].texId, texId);
  assert.equal(manager.released.length, 0);
});

test('pixel data with changed dimensions recreates the texture', () => {
  const manager = makeFakeManager();
  const entry = { src: 'raw.png', width: 2, height: 2, data: new Uint8ClampedArray(16) };
  const doc = makeFakeDoc({ 'raw.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('raw.png');
  entry.width = 3;
  entry.height = 3;
  entry.data = new Uint8ClampedArray(36);
  const resource = uploader.upload('raw.png');

  assert.equal(resource.width, 3);
  assert.equal(manager.created.length, 2);
  assert.equal(manager.released.length, 1);
});

test('missing dimensions fail closed, record the error, and publish nothing', () => {
  const manager = makeFakeManager();
  const entry = { image: { native: 1 }, src: 'nodims.png' };
  const doc = makeFakeDoc({ 'nodims.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.throws(
    () => uploader.upload('nodims.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS',
  );
  assert.equal(manager.created.length, 0);
  assert.equal(uploader.has('nodims.png'), false);
  assert.equal(uploader.resourceMap.has('nodims.png'), false);
  assert.equal(uploader.getError('nodims.png').code, 'ERR_AIR_TEXTURE_IMAGE_DIMS');

  entry.width = 4;
  entry.height = 4;
  const resource = uploader.upload('nodims.png');
  assert.equal(resource.width, 4);
  assert.equal(uploader.getError('nodims.png'), undefined, 'successful retry clears the recorded error');
});

test('zero and negative dimensions fail closed', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'zero.png': { image: { native: 1 }, width: 0, height: 5, src: 'zero.png' },
    'neg.png': { image: { native: 1 }, width: 5, height: -2, src: 'neg.png' },
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.throws(() => uploader.upload('zero.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.throws(() => uploader.upload('neg.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.equal(manager.created.length, 0);
  assert.equal(uploader.resourceMap.size, 0);
});

test('uploading a src absent from the doc cache fails closed and records the error', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.throws(
    () => uploader.upload('missing.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING',
  );
  assert.equal(uploader.getError('missing.png').code, 'ERR_AIR_TEXTURE_IMAGE_MISSING');
  assert.equal(manager.created.length, 0);
});

test('empty src fails closed', () => {
  const manager = makeFakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager, doc: makeFakeDoc({}) });

  assert.throws(() => uploader.upload(''), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_SRC');
  assert.throws(() => uploader.uploadFor({ _attrs: new Map() }), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_SRC');
  assert.equal(manager.created.length, 0);
});

test('release frees the texture, unpublishes the entry, and is idempotent', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  const texId = uploader.getEntry('a.png').texId;

  assert.equal(uploader.release('a.png'), true);
  assert.deepEqual(manager.released, [texId]);
  assert.equal(uploader.has('a.png'), false);
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.equal(uploader.getTextureHandle('a.png'), null);
  assert.equal(uploader.release('a.png'), false);
});

test('releaseAll frees every texture and clears the map', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 2, 2),
    'b.png': decodedEntry('b.png', 3, 3),
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('a.png');
  uploader.upload('b.png');
  assert.equal(tm.getStats().textures, 2);

  uploader.releaseAll();

  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(uploader.resourceMap.size, 0);
  assert.equal(uploader.getStats().entries, 0);
});

test('dispose releases all textures, unsubscribes the dirty hook, and blocks further uploads', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  assert.equal(doc.subscribers.size, 1);

  const result = uploader.dispose();

  assert.deepEqual(result, { disposed: true, alreadyDisposed: false });
  assert.equal(manager.released.length, 1);
  assert.equal(uploader.resourceMap.size, 0);
  assert.equal(doc.subscribers.size, 0);
  assert.throws(() => uploader.upload('a.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DISPOSED');
  assert.deepEqual(uploader.dispose(), { disposed: true, alreadyDisposed: true });
});

test('syncFromDoc uploads every cached src and prunes srcs that left the cache', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.deepEqual(uploader.syncFromDoc().sort(), ['a.png', 'b.png']);
  assert.equal(uploader.resourceMap.size, 2);

  doc.cache.delete('a.png');
  assert.deepEqual(uploader.syncFromDoc(), ['b.png']);

  assert.equal(uploader.has('a.png'), false);
  assert.equal(uploader.has('b.png'), true);
  assert.equal(manager.released.length, 1);
});

test('dirty batches auto-sync newly decoded images until unsubscribed', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  doc.cache.set('late.png', decodedEntry('late.png', 2, 2));
  doc.fireDirty();
  assert.equal(uploader.has('late.png'), true);

  uploader.unsubscribe();
  doc.cache.set('later.png', decodedEntry('later.png', 2, 2));
  doc.fireDirty();
  assert.equal(uploader.has('later.png'), false);
});

test('maxEntries cap fails closed for new srcs but still dedupes existing ones', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, maxEntries: 2 });

  const a = uploader.upload('a.png');
  uploader.upload('b.png');

  assert.throws(() => uploader.upload('c.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_CAP');
  assert.equal(uploader.getError('c.png').code, 'ERR_AIR_TEXTURE_IMAGE_CAP');
  assert.equal(uploader.has('c.png'), false);
  assert.equal(uploader.upload('a.png'), a, 're-upload of an existing entry is unaffected by the cap');
  assert.equal(manager.created.length, 2);
});

test('syncFromDoc fails closed with typed error on a broken entry instead of continuing past it', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'bad.png': { image: { native: 1 }, src: 'bad.png' },
    'good.png': decodedEntry('good.png', 2, 2),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.throws(
    () => uploader.syncFromDoc(),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS',
  );
  assert.equal(uploader.has('bad.png'), false);
  assert.equal(uploader.getError('bad.png').code, 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.equal(uploader.has('good.png'), false);
});

test('a gl-only uploader builds its texture manager from the injected gl', () => {
  const gl = createMockGL();
  const doc = makeFakeDoc({ 'gl.png': decodedEntry('gl.png', 3, 2) });
  const uploader = createImageResourceUploader({ gl, doc });

  const resource = uploader.upload('gl.png');

  assert.equal(resource.page, 65536);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  uploader.dispose();
  assert.equal(gl.callsTo('deleteTexture').length, 1);
});

test('upload without a texture manager or gl fails closed', () => {
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ doc });

  assert.throws(() => uploader.upload('a.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
  assert.equal(uploader.resourceMap.size, 0);
});

test('constructor validates startPage, maxEntries, filter, wrap, and textureManager shape', () => {
  const manager = makeFakeManager();
  assert.throws(() => createImageResourceUploader({ textureManager: manager, startPage: -1 }), /startPage/);
  assert.throws(() => createImageResourceUploader({ textureManager: manager, startPage: 1.5 }), /startPage/);
  assert.throws(() => createImageResourceUploader({ textureManager: manager, maxEntries: 0 }), /maxEntries/);
  assert.throws(() => createImageResourceUploader({ textureManager: manager, filter: 'cubic' }), /filter/);
  assert.throws(() => createImageResourceUploader({ textureManager: manager, wrap: 'mirror' }), /wrap/);
  assert.throws(() => createImageResourceUploader({ textureManager: {} }), /createTexture/);
});

test('getTextureHandle resolves by src and by page, and returns null for unknown keys', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  const texId = uploader.getEntry('a.png').texId;

  assert.deepEqual(uploader.getTextureHandle('a.png'), { texId });
  assert.deepEqual(uploader.getTextureHandle(65536), { texId });
  assert.equal(uploader.getTextureHandle('nope.png'), null);
  assert.equal(uploader.getTextureHandle(424242), null);
});

test('render-plan resolves img textureRef/page from the uploader resourceMap', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'hero.png': decodedEntry('hero.png', 32, 32) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  uploader.upload('hero.png');

  const img = {
    nodeId: 5,
    tagName: 'IMG',
    flags: NODE_FLAGS.IS_IMAGE,
    attributes: new Map([['src', 'hero.png']]),
    childNodes: [],
  };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [img] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [img, { x: 0, y: 0, width: 32, height: 32 }],
  ]);
  const wasmBytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  const adapter = createRenderPlanCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  let out;
  try {
    out = adapter.buildPlan({
      root,
      styleOf: () => ({}),
      styleRecordV2Of: () => encodeStyleRecordV2({ display: 'block' }),
      layoutOf: (n) => rects.get(n) || null,
      resourceMap: uploader.resourceMap,
      viewport: { width: 100, height: 100 },
    });
  } finally {
    adapter.dispose();
  }
  const plan = out.plan;
  const item = plan.items.find((entry) => entry.role === 'image');
  assert.ok(item, 'render plan emits an image texture quad');
  assert.equal(item.kind, RENDER_KIND.TEXTURE_QUAD);
  assert.equal(item.textureRef, 65536);
  assert.equal(item.texOrAtlasPage, 65536);
  assert.equal(plan.images.length, 1);
  assert.equal(plan.images[0].src, 'hero.png');
});

test('uploads work against a real vnode doc image cache populated by its loader', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = createVirtualDocument();
  doc.setImageLoader((src) => ({ image: { native: src }, width: 4, height: 3 }));

  const img = doc.createElement('img');
  img.setAttribute('src', 'real.png');

  const cached = doc.getDecodedImage('real.png');
  assert.ok(cached, 'vnode loader populated the doc image cache');
  assert.equal(doc.getDecodedImageFor(img), cached);

  const uploader = createImageResourceUploader({ textureManager: tm, doc });
  const resource = uploader.uploadFor(img);

  assert.equal(resource.src, 'real.png');
  assert.equal(resource.width, 4);
  assert.equal(resource.height, 3);
  assert.equal(resource.image.native, 'real.png');
  assert.equal(resource.page, 65536);
  assert.equal(tm.getStats().textures, 1);

  assert.deepEqual(uploader.syncFromDoc(), ['real.png']);
  assert.equal(tm.getStats().textures, 1, 'sync after upload stays deduped');
});

test('attachDoc rebinds the source doc and syncs from the new cache', () => {
  const manager = makeFakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager });

  assert.throws(() => uploader.upload('a.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING');

  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  uploader.attachDoc(doc);

  assert.equal(uploader.upload('a.png').page, 65536);
  assert.equal(doc.subscribers.size, 1);
  uploader.detachDoc();
  assert.equal(doc.subscribers.size, 0);
});

test('getStats reports entries, pages, cap, errors, and disposal state', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, maxEntries: 8 });

  uploader.upload('a.png');
  assert.throws(() => uploader.upload('missing.png'));

  const stats = uploader.getStats();
  assert.equal(stats.entries, 1);
  assert.deepEqual(stats.pages, [65536]);
  assert.equal(stats.startPage, 65536);
  assert.equal(stats.maxEntries, 8);
  assert.equal(stats.errors, 1);
  assert.equal(stats.disposed, false);

  uploader.dispose();
  assert.equal(uploader.getStats().disposed, true);
});
