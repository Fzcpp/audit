import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

function getterManager(modeRef, overrides = {}) {
  const mgr = {
    _next: 0,
    get createTexture() {
      if (modeRef.mode === 'throw') throw new Error('createTexture getter boom');
      return () => {
        mgr._next += 1;
        return mgr._next;
      };
    },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  };
  return Object.assign(mgr, overrides);
}

// M829 follow-ups after M800/M774. Each test pins a residual gap the
// M800/M774 suites left open (verified by mutation: disabling the fix
// turns the named assertion red).

function assertUploadCause(fn, messagePart) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');
    assert.ok(err.message.includes(messagePart) || (err.cause && err.cause.message.includes(messagePart)));
    return true;
  });
}

test('M829 uploader throwing createTexture getter records per-src and fails closed like a throwing create', () => {
  const modeRef = { mode: 'ok' };
  const mgr = getterManager(modeRef);
  const uploader = createImageResourceUploader({ textureManager: mgr });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });
  uploader.upload('b.png', { width: 2, height: 2, source: {} });
  assert.equal(uploader.getStats().entries, 2);

  modeRef.mode = 'throw';
  assertUploadCause(() => uploader.upload('c.png', { width: 2, height: 2, source: {} }), 'createTexture getter boom');
  assert.match(uploader.getError('c.png').message, /createTexture getter boom/);
  assert.equal(uploader.has('c.png'), false);

  assertUploadCause(() => uploader.upload('a.png', { width: 4, height: 4, source: {} }), 'createTexture getter boom');
  assert.match(uploader.getError('a.png').message, /createTexture getter boom/);
  assert.equal(uploader.has('a.png'), false, 'getter throw must unpublish the stale entry');
  assert.equal(uploader.getStats().errors, 2);
  assert.equal(uploader.getStats().errorCodes.ERR_AIR_TEXTURE_IMAGE_UPLOAD, 2);

  assertUploadCause(() => uploader.updateImageTexture(65537, { width: 2, height: 2, source: {} }), 'createTexture getter boom');
  assert.match(uploader.getError('b.png').message, /createTexture getter boom/);
  assert.equal(uploader.has('b.png'), false);

  // Recovery: the getter heals and uploads/sync work again.
  modeRef.mode = 'ok';
  uploader.upload('a.png', { width: 2, height: 2, source: {} });
  assert.equal(uploader.has('a.png'), true);
  assert.equal(uploader.getError('a.png'), undefined);
});

test('M829 uploader syncFromDoc records a flipped createTexture getter under the missing src and throws', () => {
  const modeRef = { mode: 'ok' };
  const mgr = getterManager(modeRef);
  const cache = new Map([
    ['a.png', { width: 2, height: 2, source: {} }],
    ['b.png', { width: 2, height: 2, source: {} }],
  ]);
  const doc = { imageCache: cache, getDecodedImage: (s) => cache.get(s) || null };
  const uploader = createImageResourceUploader({ textureManager: mgr, doc });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });

  modeRef.mode = 'throw';
  assertUploadCause(() => uploader.syncFromDoc(), 'createTexture getter boom');
  assert.equal(uploader.has('a.png'), true, 'already-published explicit entry is skipped by syncFromDoc');
  assert.equal(uploader.getError('a.png'), undefined);
  assert.match(uploader.getError('b.png').message, /createTexture getter boom/);
  assert.equal(uploader.has('b.png'), false);
  const stats = uploader.getStats();
  assert.equal(stats.errors, 1);
  assert.equal(stats.errorCodes.ERR_AIR_TEXTURE_IMAGE_UPLOAD, 1);
});

test('M829 uploader getTextureHandle propagates a throwing manager getter', () => {
  const mgr = {
    _next: 0,
    createTexture() { this._next += 1; return this._next; },
    release() {},
  };
  Object.defineProperty(mgr, 'getTextureHandle', {
    get() { throw new Error('getTextureHandle getter boom'); },
  });
  const uploader = createImageResourceUploader({ textureManager: mgr });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });
  assert.throws(() => uploader.getTextureHandle('a.png'), /getTextureHandle getter boom/);
  assert.throws(() => uploader.getTextureHandle(65536), /getTextureHandle getter boom/);
});

test('M829 constructors fail closed on a throwing createTexture getter', () => {
  const mgr = {};
  Object.defineProperty(mgr, 'createTexture', {
    get() { throw new Error('createTexture getter boom'); },
  });
  assert.throws(
    () => createImageRegistry({ textureManager: mgr, decodeImageBytes: async () => ({}) }),
    (err) => err instanceof TypeError && /options\.textureManager with createTexture is required/.test(err.message) && err.cause && err.cause.message === 'createTexture getter boom',
  );
  assert.throws(
    () => createImageResourceUploader({ textureManager: mgr }),
    /createTexture getter boom/,
  );
});

test('M829 registry a flipped createTexture getter settles as a recorded load error', async () => {
  const modeRef = { mode: 'ok' };
  const mgr = {
    get createTexture() {
      if (modeRef.mode === 'throw') throw new Error('createTexture getter boom');
      return () => 'texR';
    },
    release() {},
  };
  const registry = createImageRegistry({
    textureManager: mgr,
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  modeRef.mode = 'throw';

  let rejection;
  try {
    await registry.load('r');
  } catch (err) {
    rejection = err;
  }
  assert.match(rejection.message, /createTexture getter boom/);
  assert.equal(registry.getState('r'), 'error');
  assert.equal(registry.getError('r'), rejection);
  assert.equal(registry.getStats().errorCodes.UNKNOWN, 1);

  // The entry stays loadable once the getter heals (cached rejected
  // promise semantics unchanged: re-register, then load).
  modeRef.mode = 'ok';
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  assert.equal(await registry.load('r'), 'texR');
  assert.equal(registry.getState('r'), 'ready');
});

test('M829 texture-manager a throwing switch to the target unit records nothing and drops tracking', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  const b = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.getStats().boundTexId, b);
  const bindsBefore = tm.getCumulativeStats().bindChanges;

  // Switch to the bind's target unit throws before fn runs: no bind is
  // recorded, the previously bound texture stays cached, and the throw
  // surfaces verbatim.
  const originalActive = gl.activeTexture.bind(gl);
  gl.activeTexture = () => { throw new Error('switch boom'); };
  assert.throws(() => tm.bindTexture(a), /switch boom/);
  assert.equal(tm.getStats().boundTexId, b);
  assert.equal(tm.getCumulativeStats().bindChanges, bindsBefore);

  // createTexture: the GL handle is rolled back, no accounting recorded.
  assert.throws(
    () => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }),
    /switch boom/,
  );
  assert.equal(tm.getStats().textures, 2);
  assert.equal(tm.getCumulativeStats().created, 2);
  assert.equal(gl.textures[gl.textures.length - 1].deleted, true);
  gl.activeTexture = originalActive;

  // updateSubTexture: upload counters do not count the failed switch.
  const uploadsBefore = tm.getCumulativeStats().uploads;
  gl.activeTexture = () => { throw new Error('switch boom'); };
  assert.throws(
    () => tm.updateSubTexture(a, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(16) }),
    /switch boom/,
  );
  assert.equal(tm.getCumulativeStats().uploads, uploadsBefore);
  gl.activeTexture = originalActive;

  // Recovery is clean: binds and creates succeed again.
  assert.equal(tm.bindTexture(a), true);
  assert.equal(tm.getStats().boundTexId, a);
  const c = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.has(c), true);
});

test('M829 texture-manager a throwing gl.createTexture propagates with no phantom accounting', () => {
  const gl = createMockGL();
  gl.createTexture = () => { throw new Error('gl create boom'); };
  const tm = createTextureManager({ gl });
  assert.throws(
    () => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }),
    /gl create boom/,
  );
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(tm.getCumulativeStats().created, 0);
});
