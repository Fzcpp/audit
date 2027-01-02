import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, makeDeferred } from './helpers.mjs';

function errorEntryCount(errorCodes) {
  return Object.values(errorCodes).reduce((sum, count) => sum + count, 0);
}

function fakeManager(overrides = {}) {
  return Object.assign({
    _next: 0,
    createTexture() {
      this._next += 1;
      return this._next;
    },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  }, overrides);
}

function decodedPixels(width = 2, height = 2) {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function assertCodedCause(fn, expectedCauseMessage, code = 'ERR_AIR_TEXTURE_IMAGE_UPLOAD') {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code);
    let cur = err;
    while (cur) {
      if (cur.message && String(cur.message).includes(expectedCauseMessage)) return true;
      cur = cur.cause;
    }
    assert.fail(`expected cause chain to include ${expectedCauseMessage}, got ${err.message}`);
  });
}

test('M750 uploader records doc-resolution failures and fails closed on re-upload', () => {
  const cache = new Map([['a.png', decodedPixels()]]);
  let boom = false;
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      if (boom) throw new Error(`doc boom ${src}`);
      return cache.get(src) || null;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: fakeManager(), doc });
  uploader.upload('a.png');
  assert.equal(uploader.has('a.png'), true);

  boom = true;
  assert.throws(() => uploader.upload('a.png'), /doc boom a\.png/);
  assert.equal(uploader.has('a.png'), false, 'throwing re-upload must fail closed, not leave a stale published texture');
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /doc boom/);
  assert.equal(errorEntryCount(uploader.getStats().errorCodes), uploader.getStats().errors);

  // syncFromDoc isolates the throwing src instead of aborting the whole sync.
  boom = false;
  uploader.upload('a.png');
  assert.equal(uploader.has('a.png'), true);
  boom = true;
  assertCodedCause(() => uploader.syncFromDoc(), 'doc boom a.png');
  assert.equal(uploader.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /doc boom/);
});

test('M750 uploader syncFromDoc fails closed on hostile decoded entries', () => {
  const evil = {};
  Object.defineProperty(evil, 'width', { get() { throw new Error('evil width'); } });
  evil.height = 2;
  evil.data = new Uint8Array(16);
  const cache = new Map([
    ['evil.png', evil],
    ['good.png', decodedPixels()],
  ]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) { return cache.get(src) || null; },
  };
  const uploader = createImageResourceUploader({ textureManager: fakeManager(), doc });

  assertCodedCause(() => uploader.syncFromDoc(), 'evil width');
  assert.equal(uploader.has('evil.png'), false);
  assert.match(uploader.getError('evil.png').message, /evil width/);
  assert.equal(uploader.getError('evil.png').cause.message, 'evil width');
  const stats = uploader.getStats();
  assert.equal(stats.errors, 1);
  assert.equal(errorEntryCount(stats.errorCodes), stats.errors);

  assertCodedCause(() => uploader.upload('evil.png', evil), 'evil width');
  assert.equal(uploader.getError('evil.png').message, 'evil width');
});

test('M750 uploader records missing-manager failures under the src', () => {
  const cache = new Map([['a.png', decodedPixels()]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) { return cache.get(src) || null; },
  };
  const uploader = createImageResourceUploader({ doc });

  assert.throws(() => uploader.upload('a.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
  assert.equal(uploader.getError('a.png').code, 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
  assert.deepEqual(uploader.getStats().errorCodes, { ERR_AIR_TEXTURE_IMAGE_NO_MANAGER: 1 });
  assert.equal(uploader.getStats().errors, 1);

  // syncFromDoc surfaces the manager failure at its ensureTextureManager gate.
  assert.throws(() => uploader.syncFromDoc(), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
  assert.equal(uploader.getError('a.png').code, 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
});

test('M750 uploader release() clears error-only srcs and still reports unknown srcs as false', () => {
  const uploader = createImageResourceUploader({
    textureManager: fakeManager({ createTexture() { throw new Error('create boom'); } }),
  });
  assert.throws(() => uploader.upload('x.png', { width: 2, height: 2, source: {} }), /create boom/);
  assert.equal(uploader.has('x.png'), false);
  assert.equal(uploader.getStats().errors, 1);

  assert.equal(uploader.release('x.png'), true, 'error-only release clears the recorded error');
  assert.equal(uploader.getError('x.png'), undefined);
  assert.equal(uploader.getStats().errors, 0);
  assert.deepEqual(uploader.getStats().errorCodes, {});
  assert.equal(uploader.release('x.png'), false, 'second release is an unknown-src no-op');
  assert.equal(uploader.release('never.png'), false);
});

test('M750 uploader fails closed on throwing doc getters and unreadable decoded versions', () => {
  const doc = {};
  Object.defineProperty(doc, 'imageCache', { get() { throw new Error('cache getter boom'); } });
  const uploader = createImageResourceUploader({ textureManager: fakeManager(), doc });
  assert.throws(() => uploader.syncFromDoc(), /cache getter boom/);
  assertCodedCause(() => uploader.upload('a.png'), 'cache getter boom');
  assert.match(uploader.getError('a.png').message, /cache getter boom/);

  const decoded = decodedPixels();
  Object.defineProperty(decoded, 'version', { get() { throw new Error('version boom'); } });
  const uploader2 = createImageResourceUploader({ textureManager: fakeManager() });
  assertCodedCause(() => uploader2.upload('v.png', decoded), 'version boom');
  assert.equal(uploader2.has('v.png'), false);
  assert.equal(uploader2.getError('v.png').cause.message, 'version boom');
});

test('M750 uploader updateImageTexture records doc-resolution throws and fails closed', () => {
  const cache = new Map([['a.png', decodedPixels()]]);
  let boom = false;
  const doc = {
    imageCache: cache,
    getDecodedImage(src) {
      if (boom) throw new Error('update doc boom');
      return cache.get(src) || null;
    },
  };
  const uploader = createImageResourceUploader({ textureManager: fakeManager(), doc });
  const resource = uploader.upload('a.png');

  boom = true;
  assert.throws(() => uploader.updateImageTexture(resource.page), /update doc boom/);
  assert.equal(uploader.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /update doc boom/);
});

test('M750 registry caller-visible falsy rejection is the recorded Error', async () => {
  const tm = createTextureManager({ gl: createMockGL() });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => { throw null; },
  });
  registry.registerResource('f', { mime: 'image/png', bytes: new Uint8Array([1]) });

  let caught = 'unset';
  try {
    await registry.load('f');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'falsy decoder throw must not settle load() with a falsy rejection');
  assert.match(caught.message, /falsy value/);
  assert.equal(caught, registry.getError('f'), 'caller rejection and getError share the normalized Error');
  assert.equal(registry.getState('f'), 'error');
  assert.deepEqual(registry.getStats().errorCodes, { UNKNOWN: 1 });

  // Cached replay rejects with the identical normalized Error, no recount.
  await assert.rejects(registry.load('f'), (err) => err === caught);
  assert.equal(registry.getStats().loads, 1);
  assert.equal(registry.getStats().loadErrors, 1);
});

test('M750 registry throwing host release never masks stale settles and releaseAll completes', async () => {
  const gate = makeDeferred();
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return 'texS'; },
      release() { throw new Error('stale release boom'); },
    },
    decodeImageBytes: async () => {
      await gate.promise;
      return { image: {}, width: 2, height: 2 };
    },
  });
  registry.registerResource('s', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const pending = registry.load('s');
  assert.equal(registry.release('s'), true);
  gate.resolve();

  const stale = await pending.catch((err) => err);
  assert.equal(stale.code, 'ERR_AIR_TEXTURE_RELEASE_FAILED', 'throwing release surfaces typed error and never masks cleanup failure');
  assert.equal(stale.code, 'ERR_AIR_TEXTURE_RELEASE_FAILED');
  assert.equal(registry.has('s'), false);
  assert.equal(registry.getStats().loadErrors, 1);

  // releaseAll with a throwing host release still drops every entry.
  const reg2 = createImageRegistry({
    textureManager: {
      createTexture() { return 'texB'; },
      release() { throw new Error('releaseAll boom'); },
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  reg2.registerResource('k', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await reg2.load('k');
  assert.throws(() => reg2.releaseAll(), (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED');
  assert.equal(reg2.has('k'), false);
  assert.equal(reg2.getStats().resources, 0);
  assert.equal(reg2.getStats().releases, 1);
});

test('M750 uploader hostile normalization on re-upload fails closed over a published entry', () => {
  const cache = new Map([['a.png', decodedPixels()]]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) { return cache.get(src) || null; },
  };
  const uploader = createImageResourceUploader({ textureManager: fakeManager(), doc });
  uploader.upload('a.png');
  assert.equal(uploader.has('a.png'), true);
  assert.equal(uploader.resourceMap.has('a.png'), true);

  const evil = {};
  Object.defineProperty(evil, 'width', { get() { throw new Error('evil width'); } });
  evil.height = 2;
  evil.data = new Uint8Array(16);

  // Direct upload re-upload over the published entry.
  assert.throws(() => uploader.upload('a.png', evil), /evil width/);
  assert.equal(uploader.has('a.png'), false, 'hostile-normalize failure must unpublish the stale entry');
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /evil width/);

  // Re-publish, then the same failure through syncFromDoc.
  uploader.upload('a.png');
  assert.equal(uploader.has('a.png'), true);
  cache.set('a.png', evil);
  assertCodedCause(() => uploader.syncFromDoc(), 'evil width');
  assert.equal(uploader.has('a.png'), false, 'sync hostile-normalize failure must fail closed');
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /evil width/);

  // Re-publish via a good cache entry, then updateImageTexture with the
  // hostile override.
  cache.set('a.png', decodedPixels());
  const resource = uploader.upload('a.png');
  assert.equal(uploader.has('a.png'), true);
  assert.throws(() => uploader.updateImageTexture(resource.page, evil), /evil width/);
  assert.equal(uploader.has('a.png'), false, 'updateImageTexture hostile-normalize failure must fail closed');
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /evil width/);
});

test('M750 uploader manager allocation failures on re-upload fail closed over a published entry', () => {
  let failCreate = false;
  let failUpdate = false;
  const manager = fakeManager({
    createTexture() {
      if (failCreate) throw new Error('create boom');
      this._next += 1;
      return this._next;
    },
    updateSubTexture() {
      if (failUpdate) throw new Error('update boom');
    },
  });
  const uploader = createImageResourceUploader({ textureManager: manager });

  // createTexture failure on a re-upload with changed dimensions.
  uploader.upload('a.png', { width: 2, height: 2, source: {} });
  assert.equal(uploader.has('a.png'), true);
  assert.equal(uploader.resourceMap.has('a.png'), true);
  failCreate = true;
  assert.throws(() => uploader.upload('a.png', { width: 3, height: 3, source: {} }), /create boom/);
  assert.equal(uploader.has('a.png'), false, 'failed re-allocation must not leave the stale texture published');
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.match(uploader.getError('a.png').message, /create boom/);
  failCreate = false;

  // updateSubTexture failure on an in-place pixel-data re-upload.
  uploader.upload('b.png', decodedPixels());
  assert.equal(uploader.has('b.png'), true);
  failUpdate = true;
  assert.throws(() => uploader.upload('b.png', decodedPixels()), /update boom/);
  assert.equal(uploader.has('b.png'), false, 'failed in-place update must fail closed');
  assert.equal(uploader.resourceMap.has('b.png'), false);
  assert.match(uploader.getError('b.png').message, /update boom/);
  failUpdate = false;

  assert.equal(errorEntryCount(uploader.getStats().errorCodes), uploader.getStats().errors);
});

test('M750 registry explicit release propagates host throws and keeps the entry retryable', async () => {
  let failRelease = true;
  const released = [];
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return 'texB'; },
      release(id) {
        released.push(id);
        if (failRelease) throw new Error('release boom');
      },
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('r');

  assert.throws(() => registry.release('r'), /release boom/);
  assert.equal(registry.has('r'), true, 'failed explicit release leaves the entry intact');
  assert.equal(registry.get('r'), 'texB');
  assert.equal(registry.getState('r'), 'ready');
  assert.equal(registry.getStats().releases, 0);

  failRelease = false;
  assert.equal(registry.release('r'), true);
  assert.equal(registry.has('r'), false);
  assert.equal(registry.getStats().releases, 1);
  assert.deepEqual(released, ['texB', 'texB']);
});
