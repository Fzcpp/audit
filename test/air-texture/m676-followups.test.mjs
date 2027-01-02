import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createImageResourceUploader, IMAGE_PAGE_BASE } from '../../src/air-texture/image-resource-uploader.mjs';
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
    get cache() { return cache; },
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    getDecodedImageFor(img) {
      if (img && img._decodedImage) return img._decodedImage;
      const src = img && img.src;
      return src === undefined ? null : (cache.get(String(src)) ?? null);
    },
    onDirtyBatch(cb) {
      subscribers.add(cb);
      return () => { subscribers.delete(cb); };
    },
    fireDirty() {
      for (const cb of Array.from(subscribers)) cb([{ node: null, mask: 4 }]);
    },
  };
}

function decodedEntry(src, width, height, extra = {}) {
  return { image: { native: `${src}:${width}x${height}` }, width, height, src, ...extra };
}

test('node-local explicit entry stays pinned when its src later enters and leaves the doc cache', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const local = { image: { native: 'local' }, width: 4, height: 4, src: 'a.png' };
  const img = { src: 'a.png', _decodedImage: local };

  const first = uploader.uploadFor(img);
  assert.equal(first.width, 4);

  doc.cache.set('a.png', decodedEntry('a.png', 8, 8));
  const second = uploader.uploadFor(img);
  assert.equal(second.image.native, 'local', 'already-pinned explicit entry is not replaced by cache version');
  assert.equal(second.width, 4, 'explicit dimensions retained across cache insert');

  doc.cache.delete('a.png');
  uploader.syncFromDoc();
  assert.equal(uploader.has('a.png'), true, 'explicit node-local entry survives syncFromDoc after cache churn');
  assert.equal(manager.released.length, 0);
});

test('same-fingerprint dedupe of an already explicit entry does not flip it to doc-sourced', () => {
  const manager = makeFakeManager();
  const shared = decodedEntry('p.png', 2, 2);
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('p.png', shared);
  doc.cache.set('p.png', shared);
  uploader.uploadFor({ src: 'p.png', _decodedImage: shared });
  doc.cache.delete('p.png');
  uploader.syncFromDoc();

  assert.equal(uploader.has('p.png'), true, 'explicit origin survives same-fingerprint node upload and sync');
  assert.equal(uploader.getStats().releases, 0);

  doc.cache.set('p.png', shared);
  uploader.upload('p.png');
  doc.cache.delete('p.png');
  uploader.syncFromDoc();
  assert.equal(uploader.has('p.png'), false, 'explicit string upload(src) switches back to doc-sourced and prunes with cache');
});

test('doc-sourced entry re-uploaded from stale node _decodedImage after cache eviction still prunes', () => {
  const manager = makeFakeManager();
  const docEntry = decodedEntry('a.png', 2, 2);
  const doc = makeFakeDoc({ 'a.png': docEntry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const img = { src: 'a.png', _decodedImage: docEntry };

  uploader.uploadFor(img);
  doc.cache.delete('a.png');
  uploader.uploadFor(img);
  assert.equal(uploader.has('a.png'), true, 'stale node bytes re-uploaded before sync');

  uploader.syncFromDoc();
  assert.equal(uploader.has('a.png'), false, 'previously doc-sourced entry must not escape pruning via _decodedImage');
  assert.equal(uploader.getStats().releases, 1);
});

test('syncFromDoc never mass-prunes fromDoc entries on a getDecodedImageFor-only doc', () => {
  const manager = makeFakeManager();
  const byNode = new Map();
  const subscribers = new Set();
  const doc = {
    getDecodedImageFor(img) { return byNode.get(img) || null; },
    onDirtyBatch(cb) { subscribers.add(cb); return () => subscribers.delete(cb); },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const img = { src: 'node-only.png' };
  byNode.set(img, decodedEntry('node-only.png', 2, 2));

  uploader.uploadFor(img);
  assert.equal(uploader.has('node-only.png'), true);

  uploader.syncFromDoc();
  assert.equal(uploader.has('node-only.png'), true, 'unenumerable doc without getDecodedImage cannot mass-prune');

  for (const cb of Array.from(subscribers)) cb([]);
  assert.equal(uploader.has('node-only.png'), true, 'dirty batch must not drop a node-resolved entry it cannot re-resolve');

  byNode.delete(img);
  uploader.syncFromDoc();
  assert.equal(uploader.has('node-only.png'), true, 'node-keyed lookup is not keyed by src, so no blind prune');
  assert.equal(manager.released.length, 0);
});

test('updateImageTexture explicit override pins a doc-sourced entry like upload(src, decoded)', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const page = uploader.upload('a.png').page;

  const override = { image: { native: 'explicit-override' }, width: 6, height: 4, src: 'a.png' };
  uploader.updateImageTexture(page, override);
  assert.equal(uploader.get('a.png').image.native, 'explicit-override');

  doc.cache.delete('a.png');
  uploader.syncFromDoc();
  assert.equal(uploader.has('a.png'), true, 'explicit override via updateImageTexture survives cache eviction sync');

  const third = uploader.updateImageTexture(page);
  assert.equal(third.image.native, 'explicit-override', 'no-override refresh re-uses retained override bytes');
  assert.equal(third.width, 6);
});

test('updateImageTexture without override keeps doc-sourced entry prunable by doc cache', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const page = uploader.upload('a.png').page;

  uploader.updateImageTexture(page);
  doc.cache.delete('a.png');
  uploader.syncFromDoc();
  assert.equal(uploader.has('a.png'), false, 'no-override refresh keeps fromDoc origin');
});

test('uploader forwards maxTextureBytes to internally built manager and reports byte and error metrics', () => {
  const gl = createMockGL();
  const doc = makeFakeDoc({
    'small.png': decodedEntry('small.png', 2, 3),
    'huge.png': decodedEntry('huge.png', 16, 16),
  });
  const uploader = createImageResourceUploader({ gl, doc, maxTextureBytes: 100 });

  uploader.upload('small.png');
  assert.throws(() => uploader.upload('huge.png'), /budget exceeded/);

  const stats = uploader.getStats();
  assert.equal(stats.maxTextureBytes, 100);
  assert.equal(stats.entries, 1);
  assert.equal(stats.bytes, 2 * 3 * 4);
  assert.equal(stats.uploadBytes, 2 * 3 * 4, 'rejected budget upload adds no upload bytes');
  assert.equal(stats.uploads, 1);
  assert.equal(stats.errors, 1);
  assert.deepEqual(stats.errorCodes, { ERR_AIR_TEXTURE_IMAGE_UPLOAD: 1 }, 'budget RangeError normalized under ERR_AIR_TEXTURE_IMAGE_UPLOAD');
});

test('uploader byte/error metrics track updates, in-place pixel updates, releases, and error kinds', () => {
  const manager = makeFakeManager();
  const pixelDoc = decodedEntry('px.png', 2, 2, { data: new Uint8Array(16) });
  const doc = makeFakeDoc({ 'px.png': pixelDoc });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('px.png');
  assert.equal(uploader.getStats().bytes, 16);
  assert.equal(uploader.getStats().uploadBytes, 16);
  assert.equal(uploader.getEntry('px.png').byteLength, 16);

  pixelDoc.data = new Uint8Array(16).fill(3);
  uploader.updateImageTexture(uploader.get('px.png').page);
  assert.equal(uploader.getStats().uploads, 2);
  assert.equal(uploader.getStats().uploadBytes, 32, 'in-place update counts new uploaded bytes');

  uploader.upload('src.png', decodedEntry('src.png', 4, 4));
  assert.equal(uploader.getStats().bytes, 16 + 64);
  assert.equal(uploader.getStats().uploadBytes, 16 + 16 + 64);

  assert.throws(
    () => uploader.upload('bad-dims.png', { width: 0, height: 2 }),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS',
  );
  assert.deepEqual(uploader.getStats().errorCodes, { ERR_AIR_TEXTURE_IMAGE_DIMS: 1 });
  assert.equal(uploader.getStats().bytes, 80, 'invalid dims adds no live bytes');
  assert.equal(uploader.getStats().uploadBytes, 96, 'invalid dims adds no upload bytes');

  uploader.release('px.png');
  assert.equal(uploader.getStats().bytes, 64);
  assert.equal(uploader.getStats().uploadBytes, 96, 'release does not change cumulative upload bytes');
});

test('uploader errorCodes classify distinct structured error codes and clear resolved errors', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'cap1.png': decodedEntry('cap1.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, maxEntries: 1 });

  uploader.upload('cap1.png');
  assert.throws(() => uploader.upload('cap2.png', decodedEntry('cap2.png', 1, 1)), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_CAP');
  assert.throws(() => uploader.upload('cap3.png', decodedEntry('cap3.png', 1, 1)), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_CAP');
  assert.throws(() => uploader.upload('missing.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING');

  let stats = uploader.getStats();
  assert.equal(stats.errors, 3);
  assert.deepEqual(stats.errorCodes, { ERR_AIR_TEXTURE_IMAGE_CAP: 2, ERR_AIR_TEXTURE_IMAGE_MISSING: 1 });
  assert.equal(stats.maxTextureBytes, null, 'injected manager budget is not assumed');
  assert.equal(stats.bytes, 4);
  assert.equal(stats.uploadBytes, 4);

  uploader.release('cap1.png');
  uploader.upload('cap2.png', decodedEntry('cap2.png', 2, 2));
  stats = uploader.getStats();
  assert.equal(stats.bytes, 16, 'released 1x1 entry replaced by 2x2 entry');
  assert.equal(stats.uploadBytes, 4 + 16);
  assert.equal(stats.errors, 2, 'successful upload clears its own error only');
  assert.deepEqual(stats.errorCodes, { ERR_AIR_TEXTURE_IMAGE_CAP: 1, ERR_AIR_TEXTURE_IMAGE_MISSING: 1 });

  assert.throws(() => uploader.upload(''), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_SRC');
  assert.equal(uploader.getStats().errorCodes.ERR_AIR_TEXTURE_IMAGE_SRC, 1);

  uploader.releaseAll();
  assert.equal(uploader.getStats().errors, 0);
  assert.deepEqual(uploader.getStats().errorCodes, {});
  assert.equal(uploader.getStats().bytes, 0);
  assert.equal(uploader.getStats().uploadBytes, 20, 'cumulative uploadBytes survives releaseAll');
});

test('maxTextureBytes option on uploader rejects NaN and negative values at construction', () => {
  const manager = makeFakeManager();
  assert.throws(() => createImageResourceUploader({ textureManager: manager, maxTextureBytes: -1 }), /maxTextureBytes/);
  assert.throws(() => createImageResourceUploader({ textureManager: manager, maxTextureBytes: 'abc' }), /maxTextureBytes/);
});

test('texture manager getBudgetStats reports headroom without touching pinned getStats/getCumulativeStats shapes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 100 });

  assert.deepEqual(tm.getBudgetStats(), {
    textures: 0,
    totalTextureBytes: 0,
    maxTextureBytes: 100,
    remainingTextureBytes: 100,
    peakTextureBytes: 0,
    budgetRejections: 0,
  });

  const a = tm.createTexture({ width: 5, height: 5, data: new Uint8Array(100) });
  tm.acquire(a);
  let b = tm.getBudgetStats();
  assert.equal(b.textures, 1);
  assert.equal(b.remainingTextureBytes, 0);
  assert.equal(b.peakTextureBytes, 100);

  assert.throws(() => tm.createTexture({ width: 1, height: 1 }), /budget exceeded/);
  b = tm.getBudgetStats();
  assert.equal(b.budgetRejections, 1);
  assert.equal(b.textures, 1, 'budget rejection creates no texture');

  assert.equal(tm.release(a), false, 'partial refcount release keeps texture');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 100);
  assert.equal(tm.release(a), true);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 0);
  assert.equal(tm.getBudgetStats().remainingTextureBytes, 100);
  assert.equal(tm.getBudgetStats().peakTextureBytes, 100);

  assert.deepEqual(Object.keys(tm.getStats()).sort(), [
    'boundTexId', 'lastBindChanges', 'textures', 'totalTextureBytes', 'uploadBytes', 'uploads',
  ]);
  assert.deepEqual(Object.keys(tm.getCumulativeStats()).sort(), [
    'bindChanges', 'budgetRejections', 'created', 'peakTextureBytes', 'released',
    'suppressedBinds', 'suppressedBindsFrame', 'texParameteriIssued', 'texParameteriSuppressed', 'uploadBytes', 'uploads',
  ]);

  const unlimited = createTextureManager({ gl: createMockGL() });
  assert.equal(unlimited.getBudgetStats().maxTextureBytes, Infinity);
  assert.equal(unlimited.getBudgetStats().remainingTextureBytes, Infinity);
});

test('glyph-page shelf and blit contracts remain unchanged (defrag deferred as documented)', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16 });
  assert.deepEqual(page.alloc({ width: 4, height: 4 }), { x: 1, y: 1 });
  assert.deepEqual(page.alloc({ width: 4, height: 4 }), { x: 6, y: 1 });
  page.blit({ x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(9) });
  assert.equal(page.getPixels()[1 * 16 + 1], 9);
  assert.equal(page.getStats().allocated, 2);
  assert.equal(page.getStats().allocatedPixels, 32);
  assert.equal(IMAGE_PAGE_BASE, 65536);
});
