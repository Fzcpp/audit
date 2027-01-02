import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createImageResourceUploader, IMAGE_PAGE_BASE } from '../../src/air-texture/image-resource-uploader.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_PATH = new URL('../../src/air-texture/image-resource-uploader.mjs', import.meta.url);

function makeManager(overrides = {}) {
  let nextId = 1;
  const calls = { create: 0, update: 0, release: 0, fallbackCreate: 0 };
  const manager = {
    calls,
    createTexture() {
      calls.create += 1;
      return nextId++;
    },
    updateSubTexture() {
      calls.update += 1;
    },
    release() {
      calls.release += 1;
    },
    getTextureHandle(texId) {
      return { texId };
    },
    ...overrides,
  };
  return manager;
}

test('ADR-037 provenance pin and clean single-path source surface', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(typeof createImageResourceUploader, 'function');
  assert.equal(createImageResourceUploader.length, 0);
  assert.equal(IMAGE_PAGE_BASE, 65536);
  const src = readFileSync(SRC_PATH, 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.equal(src.includes("from 'node:"), false);
  assert.equal(/catch\s*\(\s*_[a-zA-Z]*/.test(src), false, 'no underscore-swallow catch handlers');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(src), false, 'no empty catch blocks');
});

test('texture-manager createTexture failure fails closed typed with cause and never invokes fallback creation', () => {
  const injected = new Error('gpu device lost during create');
  let fallbackSpy = 0;
  const manager = makeManager({
    createTexture() {
      throw injected;
    },
    createFallbackTexture() {
      fallbackSpy += 1;
      return 999;
    },
  });
  const entries = new Map([['hero.png', { image: { native: 'hero' }, width: 4, height: 4, src: 'hero.png' }]]);
  const doc = {
    imageCache: entries,
    getDecodedImage: (src) => entries.get(src) || null,
    getDecodedImageFor() {
      fallbackSpy += 1;
      return null;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  assert.throws(
    () => uploader.upload('hero.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_UPLOAD' && err.cause === injected,
  );
  assert.equal(fallbackSpy, 0);
  assert.equal(uploader.has('hero.png'), false);
});

test('createTexture throw propagates typed cause, unpublishes stale texture, and never retries fallback path', () => {
  const first = { image: { native: 1 }, width: 2, height: 2, src: 'hero.png', version: 1 };
  const entries = new Map([['hero.png', first]]);
  let fallbackSpy = 0;
  let shouldThrow = false;
  const injected = new Error('texImage2D device failure');
  const manager = makeManager({
    createTexture() {
      if (shouldThrow) throw injected;
      return 41;
    },
    createFallbackTexture() {
      fallbackSpy += 1;
      return 42;
    },
  });
  const doc = { imageCache: entries, getDecodedImage: (src) => entries.get(src) || null };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  uploader.upload('hero.png');
  assert.equal(uploader.has('hero.png'), true);

  shouldThrow = true;
  entries.set('hero.png', { ...first, version: 2 });
  assert.throws(
    () => uploader.upload('hero.png'),
    (err) => {
      assert.equal(err.code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');
      assert.equal(err.cause, injected);
      assert.equal(err.message, injected.message);
      assert.equal(uploader.getError('hero.png'), err);
      return true;
    },
  );
  assert.equal(uploader.has('hero.png'), false, 'stale published texture unpublished on failure');
  assert.equal(uploader.resourceMap.has('hero.png'), false);
  assert.equal(fallbackSpy, 0, 'fallback texture/doc path never invoked');
});

test('throwing option, decoded, and doc getters propagate with cause and never fall back to secondary fields', () => {
  const optCause = new Error('hostile startPage getter');
  let aliasReads = 0;
  const opts = {
    get startPage() { throw optCause; },
    get imagePageBase() { aliasReads += 1; return 90000; },
  };
  assert.throws(
    () => createImageResourceUploader(opts),
    (err) => err === optCause || err.cause === optCause,
  );
  assert.equal(aliasReads, 0, 'imagePageBase alias fallback never read after startPage getter throw');

  const hintCause = new Error('hostile sampling getter');
  let cacheFallbackReads = 0;
  const badDecoded = {
    width: 2,
    height: 2,
    get sampling() { throw hintCause; },
    image: { native: 'bad' },
  };
  const doc = {
    getDecodedImage() { return badDecoded; },
    imageCache: {
      get() { cacheFallbackReads += 1; return { width: 2, height: 2, image: {} }; },
      keys() { return ['bad.png'][Symbol.iterator](); },
    },
  };
  const manager = makeManager();
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  assert.throws(
    () => uploader.upload('bad.png'),
    (err) => {
      assert.equal(err.code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');
      assert.equal(err.cause, hintCause);
      return true;
    },
  );
  assert.equal(cacheFallbackReads, 0, 'imageCache.get fallback never used when getDecodedImage throws/returns failing entry');
  assert.equal(manager.calls.create, 0, 'no texture created for failing decoded getter');

  const docCause = new Error('doc getDecodedImage rejected');
  let cacheGetCalls = 0;
  const throwingDoc = {
    getDecodedImage() { throw docCause; },
    imageCache: {
      get() { cacheGetCalls += 1; return { width: 2, height: 2, image: {} }; },
      keys() { return ['doc.png'][Symbol.iterator](); },
    },
  };
  const uploader2 = createImageResourceUploader({ textureManager: manager, doc: throwingDoc });
  assert.throws(
    () => uploader2.upload('doc.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_UPLOAD' && err.cause === docCause,
  );
  assert.equal(cacheGetCalls, 0, 'cache.get fallback leg never invoked after getDecodedImage throw');
  assert.equal(manager.calls.create, 0);
});

test('subscribe, dirty-batch sync, unsubscribe, release, and handle failures never swallow or fall back', () => {
  const subCause = new Error('onDirtyBatch subscription failed');
  let fallbackSubSpy = 0;
  assert.throws(
    () => createImageResourceUploader({
      textureManager: makeManager(),
      doc: {
        onDirtyBatch() { throw subCause; },
        subscribe() { fallbackSubSpy += 1; },
      },
    }),
    (err) => err === subCause || err.cause === subCause,
  );
  assert.equal(fallbackSubSpy, 0);

  let dirtyCb = null;
  const cache = new Map([['a.png', { image: {}, width: 2, height: 2, src: 'a.png' }]]);
  const syncCause = new Error('dirty sync create failed');
  let throwCreate = false;
  const manager = makeManager({
    createTexture() {
      if (throwCreate) throw syncCause;
      return 7;
    },
    release() { throw new Error('release failed'); },
    getTextureHandle() { throw new Error('handle failed'); },
  });
  const doc = {
    imageCache: cache,
    getDecodedImage: (src) => cache.get(src) || null,
    onDirtyBatch(cb) { dirtyCb = cb; return () => { throw new Error('unsubscribe failed'); }; },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  throwCreate = true;
  assert.throws(() => dirtyCb(), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_UPLOAD' && err.cause === syncCause);
  throwCreate = false;
  uploader.upload('a.png');
  assert.throws(() => uploader.getTextureHandle('a.png'), /handle failed/);
  assert.throws(() => uploader.release('a.png'), /release failed/);
  assert.equal(uploader.has('a.png'), false, 'entry dropped deterministically even when release throws');
  assert.throws(() => uploader.unsubscribe(), /unsubscribe failed/);
});

test('syncFromDoc aborts fail-closed on first failing entry instead of silently continuing', () => {
  const badCause = new Error('bad entry decode exploded');
  const cache = new Map([
    ['bad.png', { image: {}, width: 0, height: 2, src: 'bad.png' }],
    ['good.png', { image: { native: 'good' }, width: 2, height: 2, src: 'good.png' }],
  ]);
  const manager = makeManager();
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      if (src === 'bad.png') throw badCause;
      return cache.get(src) || null;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  assert.throws(
    () => uploader.syncFromDoc(),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_UPLOAD' && err.cause === badCause,
  );
  assert.equal(uploader.has('good.png'), false, 'sync aborts on failure instead of skipping and continuing');
  assert.equal(manager.calls.create, 0);
});
