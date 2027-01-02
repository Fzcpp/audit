import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL as createBaseMockGL, makeDeferred } from './helpers.mjs';

function createMockGL() {
  const gl = createBaseMockGL();
  gl.TEXTURE_BINDING_2D = 0x8069;
  const enabledCaps = new Set();
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    if (pname === gl.TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return baseGetParameter.call(gl, pname);
  };
  gl.isEnabled = function isEnabled(cap) { return enabledCaps.has(cap); };
  gl.enable = function enable(cap) { enabledCaps.add(cap); };
  gl.disable = function disable(cap) { enabledCaps.delete(cap); };
  return gl;
}

test('byte resource decodes once, creates texture with decoded dimensions/source, and caches texId', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const decodedImage = { width: 4, height: 2 };
  let decodeCalls = 0;
  const bytes = new Uint8Array([1, 2, 3]);

  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (input, mime) => {
      decodeCalls += 1;
      assert.equal(input, bytes);
      assert.equal(mime, 'image/png');
      return { image: decodedImage, width: 4, height: 2 };
    },
  });

  registry.registerResource('hero', { mime: 'image/png', bytes });
  const texId = await registry.load('hero');
  assert.equal(decodeCalls, 1);
  assert.equal(registry.get('hero'), texId);
  assert.equal(registry.getState('hero'), 'ready');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(tm.getStats().uploadBytes, 4 * 2 * 4);

  const again = await registry.load('hero');
  assert.equal(again, texId);
  assert.equal(decodeCalls, 1, 'completed load does not decode again');
});

test('concurrent load calls for the same resourceId share one decode and resolve to same texId', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const gate = makeDeferred();
  let decodeCalls = 0;
  const nativeImage = { width: 3, height: 3 };

  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      await gate.promise;
      return { image: nativeImage, width: 3, height: 3 };
    },
  });

  registry.registerResource('card', { mime: 'image/webp', bytes: new Uint8Array([9]) });
  const p1 = registry.load('card');
  const p2 = registry.load('card');
  assert.equal(p1, p2, 'in-flight promise identity cached');
  gate.resolve();

  const [t1, t2] = await Promise.all([p1, p2]);
  assert.equal(t1, t2);
  assert.equal(decodeCalls, 1);
  assert.equal(tm.getStats().textures, 1);
});

test('concurrent decode failure propagates to all waiters, records error, and never creates texture', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const gate = makeDeferred();
  const boom = new Error('corrupt PNG header');
  let decodeCalls = 0;

  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      return gate.promise;
    },
  });

  registry.registerResource('broken', { mime: 'image/png', bytes: new Uint8Array([0]) });
  const p1 = registry.load('broken');
  const p2 = registry.load('broken');
  gate.reject(boom);

  await assert.rejects(p1, (err) => err === boom);
  await assert.rejects(p2, (err) => err === boom);
  assert.equal(decodeCalls, 1);
  assert.equal(registry.getError('broken'), boom);
  assert.equal(registry.getState('broken'), 'error');
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
});

test('failed load can be retried explicitly and succeed afterwards', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  let attempt = 0;
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('temporary decode failure');
      return { source: { native: true }, width: 2, height: 2 };
    },
  });

  registry.registerResource('retryable', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await assert.rejects(registry.load('retryable'), /temporary decode failure/);
  assert.equal(registry.getState('retryable'), 'error');

  registry.registerResource('retryable', { mime: 'image/png', bytes: new Uint8Array([2]) });
  const texId = await registry.load('retryable');
  assert.equal(attempt, 2);
  assert.equal(registry.getState('retryable'), 'ready');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(tm.getStats().uploadBytes, 16);
});

test('repeated load after failure reuses recorded failure until re-registered', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  let decodeCalls = 0;
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      throw new Error('decode boom');
    },
  });

  registry.registerResource('bad', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await assert.rejects(registry.load('bad'), /decode boom/);
  await assert.rejects(registry.load('bad'), /decode boom/);
  assert.equal(decodeCalls, 1, 'failure is cached like settled load results');
  assert.ok(registry.getError('bad') instanceof Error);
});

test('direct source descriptor { source, width, height } skips decodeImageBytes', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  let decodeCalls = 0;
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      throw new Error('decoder must not be called for source descriptor');
    },
  });
  const source = { canvas: true, width: 6, height: 5 };
  registry.registerResource('predecoded', { source, width: 6, height: 5 });

  const texId = await registry.load('predecoded');
  assert.equal(decodeCalls, 0);
  assert.equal(tm.getTextureInfo(texId).width, 6);
  assert.equal(tm.getTextureInfo(texId).height, 5);
});

test('load of unknown resource rejects cleanly without touching textureManager', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ image: {}, width: 1, height: 1 }),
  });

  await assert.rejects(registry.load('missing'), /unregistered resource/);
  assert.equal(tm.getStats().textures, 0);
});

test('releaseAll releases every texture, clears registry and invalidates in-flight loads safely', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const gate = makeDeferred();
  let decodeCalls = 0;

  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (bytes) => {
      decodeCalls += 1;
      if (bytes[0] === 1) {
        await gate.promise;
      }
      return { image: { width: 2, height: 2 }, width: 2, height: 2 };
    },
  });

  registry.registerResource('fast', { mime: 'image/png', bytes: new Uint8Array([0]) });
  registry.registerResource('slow', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('fast');
  const slowPromise = registry.load('slow');
  assert.equal(decodeCalls, 2);
  assert.equal(tm.getStats().textures, 1);

  registry.releaseAll();
  assert.equal(tm.getStats().textures, 0);
  assert.equal(registry.has('fast'), false);
  assert.equal(registry.has('slow'), false);

  gate.resolve();
  await assert.rejects(slowPromise, /released or replaced while loading/);
  assert.equal(tm.getStats().textures, 0, 'late decode result after releaseAll is recycled, not leaked');
  assert.equal(tm.getStats().totalTextureBytes, 0);
});

test('re-registering an already loaded resource releases the old texture handle', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (bytes) => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
  });

  registry.registerResource('icon', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const first = await registry.load('icon');
  assert.equal(tm.getStats().textures, 1);

  registry.registerResource('icon', { source: { width: 2, height: 2 }, width: 2, height: 2 });
  assert.equal(tm.getStats().textures, 0, 'previous texture released on re-register');

  const second = await registry.load('icon');
  assert.notEqual(second, first);
  assert.equal(tm.getStats().textures, 1);
});

test('createImageRegistry validates required textureManager dependency', () => {
  assert.throws(() => createImageRegistry({ decodeImageBytes: async () => ({}) }), /textureManager/);
});
