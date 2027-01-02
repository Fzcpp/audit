import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, makeDeferred } from './helpers.mjs';

function errorEntryCount(errorCodes) {
  return Object.values(errorCodes).reduce((sum, count) => sum + count, 0);
}

test('image-registry getStats survives a throwing own .code getter and maps it to UNKNOWN', async () => {
  const tm = createTextureManager({ gl: createMockGL() });
  const evil = new Error('evil code');
  Object.defineProperty(evil, 'code', {
    configurable: true,
    get() { throw new Error('code getter boom'); },
  });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => { throw evil; },
  });

  registry.registerResource('evil', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await assert.rejects(registry.load('evil'), (err) => err === evil);
  assert.equal(registry.getError('evil'), evil, 'truthy thrown error is still recorded as-is');

  const stats = registry.getStats();
  assert.equal(stats.states.error, 1);
  assert.deepEqual(stats.errorCodes, { UNKNOWN: 1 });
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);
});

function createRegistryMockGL() {
  const gl = createMockGL();
  gl.isEnabled = () => false;
  return gl;
}

test('image-registry stale mid-flight settles are marked, counted only cumulatively and never enter live error state', async () => {
  const tm = createTextureManager({ gl: createRegistryMockGL() });
  const gate = makeDeferred();
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (bytes) => {
      if (bytes[0] === 1) {
        await gate.promise;
        return { image: { width: 2, height: 2 }, width: 2, height: 2 };
      }
      return { image: { width: 3, height: 3 }, width: 3, height: 3 };
    },
  });

  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const staleLoad = registry.load('r');
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([2]) });
  const freshTex = await registry.load('r');

  gate.resolve();
  const staleError = await staleLoad.catch((err) => err);
  assert.ok(staleError instanceof Error);
  assert.equal(staleError.code, 'ERR_AIR_TEXTURE_STALE_LOAD');
  assert.equal(staleError.stale, true);
  assert.match(staleError.message, /released or replaced while loading/);

  const stats = registry.getStats();
  assert.equal(registry.getState('r'), 'ready', 'replacement entry stays ready');
  assert.equal(registry.get('r'), freshTex);
  assert.equal(registry.getError('r'), null, 'stale failure does not write the replacement entry error');
  assert.equal(stats.states.ready, 1);
  assert.equal(stats.states.error, 0);
  assert.deepEqual(stats.errorCodes, {}, 'stale settle never enters live errorCodes');
  assert.equal(stats.loads, 2);
  assert.equal(stats.loadErrors, 1, 'settled stale rejection still counts cumulatively (M692)');
  assert.equal(stats.releases, 0, 'internal recycle is not an explicit release');
  assert.equal(tm.getStats().textures, 1, 'stale texture was released');

  // Release-while-loading path (captured generation bumped by releaseAll).
  registry.registerResource('gone', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const deadLoad = registry.load('gone');
  registry.releaseAll();
  gate.resolve();
  const deadError = await deadLoad.catch((err) => err);
  assert.equal(deadError.code, 'ERR_AIR_TEXTURE_STALE_LOAD');
  assert.equal(deadError.stale, true);
  assert.equal(registry.has('gone'), false);
  const after = registry.getStats();
  assert.equal(after.states.error, 0);
  assert.deepEqual(after.errorCodes, {});
  assert.equal(after.loadErrors, 2);
  assert.equal(after.releases, 2, 'releaseAll counts the live entries it dropped (r and gone)');
});

test('uploader normalizes falsy manager throws so getError and errorCodes reconcile', () => {
  const fakeTm = {
    createTexture() { return 1; },
    release() {},
    getTextureHandle() { return {}; },
    updateSubTexture() { throw null; },
  };
  const uploader = createImageResourceUploader({ textureManager: fakeTm });

  uploader.upload('b.png', { data: new Uint8Array(16), width: 2, height: 2 });
  let thrown;
  try {
    uploader.upload('b.png', { data: new Uint8Array(16), width: 2, height: 2 });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error, 'falsy manager throw surfaces as a truthy Error to the caller');
  assert.equal(thrown.message, 'null');
  assert.equal(thrown.code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');

  const recorded = uploader.getError('b.png');
  assert.equal(recorded, thrown, 'caller throw and recorded error are the same normalized Error');
  assert.ok(recorded instanceof Error);
  const stats = uploader.getStats();
  assert.equal(stats.errors, 1);
  assert.deepEqual(stats.errorCodes, { ERR_AIR_TEXTURE_IMAGE_UPLOAD: 1 });
  assert.equal(errorEntryCount(stats.errorCodes), stats.errors, 'errorCodes sum reconciles with errors');

  const fakeTm2 = {
    createTexture() { throw ''; },
    release() {},
    getTextureHandle() { return {}; },
  };
  const uploader2 = createImageResourceUploader({ textureManager: fakeTm2 });
  let thrown2;
  try {
    uploader2.upload('c.png', { source: { width: 2, height: 2 }, width: 2, height: 2 });
  } catch (err) {
    thrown2 = err;
  }
  assert.ok(thrown2 instanceof Error);
  assert.equal(thrown2.message, '');
  assert.equal(thrown2.code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');
  assert.equal(uploader2.getError('c.png'), thrown2);
  assert.deepEqual(uploader2.getStats().errorCodes, { ERR_AIR_TEXTURE_IMAGE_UPLOAD: 1 });
  assert.equal(uploader2.getStats().errors, 1);
});

test('uploader fails closed with cause when manager throw has a throwing code getter', () => {
  const evil = new Error('evil code');
  Object.defineProperty(evil, 'code', {
    configurable: true,
    get() { throw new Error('code getter boom'); },
  });
  const fakeTm = {
    createTexture() { throw evil; },
    release() {},
    getTextureHandle() { return {}; },
  };
  const uploader = createImageResourceUploader({ textureManager: fakeTm });

  let thrown;
  assert.throws(
    () => uploader.upload('evil.png', { source: { width: 2, height: 2 }, width: 2, height: 2 }),
    (err) => {
      thrown = err;
      return err instanceof Error && err.message === 'code getter boom' && err.cause && err.cause.message === 'code getter boom';
    },
  );
  assert.equal(uploader.getError('evil.png'), thrown);
  assert.equal(uploader.has('evil.png'), false);
});
