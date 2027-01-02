import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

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

// M774 follow-ups after M750 fail-closed uploads. Each test pins a gap the
// M750 suite left open (verified by mutation: disabling the fix turns the
// named assertion red).

test('M774 texture-manager release unaccounts before a throwing gl.deleteTexture', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  const b = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.getStats().totalTextureBytes, 32);

  const originalDelete = gl.deleteTexture.bind(gl);
  let failDelete = true;
  gl.deleteTexture = (handle) => {
    if (failDelete) throw new Error('gl delete boom');
    return originalDelete(handle);
  };

  // The host throw still surfaces, but the record is fully unaccounted.
  assert.throws(() => tm.release(a), /gl delete boom/);
  assert.equal(tm.has(a), false);
  assert.equal(tm.has(b), true);
  assert.equal(tm.getStats().textures, 1);
  assert.equal(tm.getStats().totalTextureBytes, 16);
  assert.equal(tm.getCumulativeStats().released, 1);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 16);

  // Second release is a clean no-op lookup, not a re-throw.
  assert.equal(tm.release(a), false);
  failDelete = false;

  // destroyAll with a throwing delete still sweeps every remaining record
  // and rethrows the first failure afterwards.
  gl.deleteTexture = () => { throw new Error('gl delete boom 2'); };
  assert.throws(() => tm.destroyAll(), /gl delete boom 2/);
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(tm.has(b), false);
  assert.equal(tm.getCumulativeStats().released, 2);
  gl.deleteTexture = originalDelete;
  tm.destroyAll();
  assert.equal(tm.getStats().textures, 0);
});

test('M774 texture-manager create rollback propagates host deleteTexture failure', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });

  const originalSub = gl.texSubImage2D.bind(gl);
  gl.texSubImage2D = () => { throw new Error('sub boom'); };
  gl.deleteTexture = () => { throw new Error('delete boom'); };

  assert.throws(
    () => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }),
    /delete boom/,
    'rollback delete failure propagates when host deleteTexture throws',
  );
  assert.equal(tm.getStats().textures, 1, 'only the pre-existing texture remains');
  assert.equal(tm.getStats().totalTextureBytes, 16);
  assert.equal(tm.getCumulativeStats().created, 1);
  gl.texSubImage2D = originalSub;
});

test('M774 uploader syncFromDoc records a missing-manager failure under the first cached src before throwing', () => {
  const cache = new Map([
    ['a.png', decodedPixels()],
    ['b.png', decodedPixels()],
  ]);
  const doc = {
    imageCache: cache,
    getDecodedImage(src) { return cache.get(src) || null; },
  };
  const uploader = createImageResourceUploader({ doc });

  assert.throws(() => uploader.syncFromDoc(), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
  assert.equal(uploader.getError('a.png')?.code, 'ERR_AIR_TEXTURE_IMAGE_NO_MANAGER');
  assert.equal(uploader.getError('b.png'), undefined, 'syncFromDoc records only the first failing src before throwing');
  const stats = uploader.getStats();
  assert.equal(stats.errors, 1);
  assert.deepEqual(stats.errorCodes, { ERR_AIR_TEXTURE_IMAGE_NO_MANAGER: 1 });
  assert.equal(uploader.has('a.png'), false);
  assert.equal(uploader.has('b.png'), false);
});

test('M774 uploader records img-resolution throws with no trustworthy src under the empty src', () => {
  const manager = fakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager });

  const evilImg = {};
  Object.defineProperty(evilImg, 'src', { get() { throw new Error('src boom'); } });
  let caught;
  try {
    uploader.upload(evilImg);
  } catch (err) {
    caught = err;
  }
  assert.match(caught.message, /src boom/);
  assert.equal(caught.code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');
  assert.equal(uploader.getError(''), caught, 'recorded error is caller-visible under the empty src');
  assert.equal(uploader.getStats().errors, 1);
  assert.equal(uploader.getStats().errorCodes.ERR_AIR_TEXTURE_IMAGE_UPLOAD, 1);

  // Same through a doc-attached uploader (srcOfImg throws inside the doc branch).
  const uploader2 = createImageResourceUploader({
    textureManager: manager,
    doc: { imageCache: new Map(), getDecodedImage: () => null },
  });
  assert.throws(() => uploader2.upload(evilImg), /src boom/);
  assert.match(uploader2.getError('').message, /src boom/);
  assert.equal(uploader2.getStats().errors, 1);

  // The empty-src record clears like an error-only src.
  assert.equal(uploader.release(''), true);
  assert.equal(uploader.getError(''), undefined);
  assert.equal(uploader.getStats().errors, 0);
});

test('M774 registry re-register replaces the entry even when the displaced release throws', async () => {
  let failRelease = true;
  const released = [];
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return 'texR'; },
      release(id) {
        released.push(id);
        if (failRelease) throw new Error('release boom');
      },
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('r');
  assert.equal(registry.getState('r'), 'ready');
  assert.equal(registry.get('r'), 'texR');

  assert.throws(
    () => registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) }),
    /release boom/,
    'the displaced-release throw still surfaces (same contract as release())',
  );

  // The new descriptor entry is installed; the old ready texture is gone.
  assert.equal(registry.has('r'), true);
  assert.equal(registry.getState('r'), 'registered');
  assert.equal(registry.get('r'), null);
  assert.deepEqual(released, ['texR']);

  // The replacement entry loads normally afterwards.
  failRelease = false;
  assert.equal(await registry.load('r'), 'texR');
  assert.equal(registry.getState('r'), 'ready');

  // Clean re-register: returns the id, displaces the texture exactly once.
  assert.equal(registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) }), 'r');
  assert.equal(registry.getState('r'), 'registered');
  assert.deepEqual(released, ['texR', 'texR']);
});
