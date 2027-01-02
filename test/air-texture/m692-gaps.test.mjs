import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL as createBaseMockGL, makeDeferred } from './helpers.mjs';

function createMockGL() {
  const gl = createBaseMockGL();
  gl.TEXTURE_BINDING_2D = 0x8069;
  gl.UNPACK_ROW_LENGTH = 0x0cf2;
  gl.UNPACK_IMAGE_HEIGHT = 0x806e;
  gl.UNPACK_COLORSPACE_CONVERSION_WEBGL = 0x9243;
  gl.BROWSER_DEFAULT_WEBGL = 0x9244;
  gl.PIXEL_UNPACK_BUFFER = 0x88ec;
  gl.PIXEL_UNPACK_BUFFER_BINDING = 0x88ef;
  gl.pixelStore.set(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStore.set(gl.UNPACK_IMAGE_HEIGHT, 0);
  gl.pixelStore.set(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  const enabledCaps = new Set();
  let pboBinding = null;
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    const base = baseGetParameter.call(this, pname);
    if (pname === gl.TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (pname === gl.PIXEL_UNPACK_BUFFER_BINDING) return pboBinding;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return base;
  };
  gl.isEnabled = function isEnabled(cap) {
    gl.calls.push({ method: 'isEnabled', args: [cap], activeUnit: gl.activeUnit });
    return enabledCaps.has(cap);
  };
  gl.enable = function enable(cap) {
    gl.calls.push({ method: 'enable', args: [cap], activeUnit: gl.activeUnit });
    enabledCaps.add(cap);
  };
  gl.disable = function disable(cap) {
    gl.calls.push({ method: 'disable', args: [cap], activeUnit: gl.activeUnit });
    enabledCaps.delete(cap);
  };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    gl.calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit: gl.activeUnit });
    if (target === gl.PIXEL_UNPACK_BUFFER) pboBinding = buffer;
  };
  return gl;
}

test('image-registry getStats starts empty and tracks registered entries without counting loads', () => {
  const tm = createTextureManager({ gl: createMockGL() });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ image: {}, width: 1, height: 1 }),
  });

  assert.deepEqual(registry.getStats(), {
    resources: 0,
    states: { registered: 0, loading: 0, ready: 0, error: 0 },
    loads: 0,
    loadErrors: 0,
    releases: 0,
    errorCodes: {},
  });

  registry.registerResource('a', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  registry.registerResource('b', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const stats = registry.getStats();
  assert.equal(stats.resources, 2);
  assert.equal(stats.states.registered, 2);
  assert.equal(stats.loads, 0, 'register alone starts no load');
  assert.equal(stats.loadErrors, 0);
  assert.equal(stats.releases, 0);
});

test('image-registry getStats counts one in-flight load and deduped replays do not recount', async () => {
  const gate = makeDeferred();
  let decodeCalls = 0;
  const tm = createTextureManager({ gl: createMockGL() });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      await gate.promise;
      return { image: { width: 2, height: 2 }, width: 2, height: 2 };
    },
  });

  registry.registerResource('hero', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const p1 = registry.load('hero');
  const p2 = registry.load('hero');
  assert.equal(p1, p2, 'concurrent loads share the cached promise');

  let stats = registry.getStats();
  assert.equal(stats.loads, 1, 'only startLoad counts; the replay shares it');
  assert.equal(stats.loadErrors, 0);
  assert.equal(stats.states.loading, 1);
  assert.equal(decodeCalls, 1);

  gate.resolve();
  await p1;
  stats = registry.getStats();
  assert.equal(stats.states.ready, 1);
  assert.equal(stats.states.loading, 0);
  assert.equal(stats.loads, 1);

  await registry.load('hero');
  assert.equal(registry.getStats().loads, 1, 'settled replay does not recount as a new load');
});

test('image-registry getStats groups settled failures by error code and counts the cached rejection once', async () => {
  const tm = createTextureManager({ gl: createMockGL() });
  const coded = new Error('corrupt header');
  coded.code = 'ERR_DECODE';
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (bytes) => {
      if (bytes[0] === 1) throw coded;
      throw new Error('plain failure');
    },
  });

  registry.registerResource('coded', { mime: 'image/png', bytes: new Uint8Array([1]) });
  registry.registerResource('plain', { mime: 'image/png', bytes: new Uint8Array([2]) });
  await assert.rejects(registry.load('coded'), (err) => err === coded);
  await assert.rejects(registry.load('plain'), /plain failure/);

  let stats = registry.getStats();
  assert.equal(stats.loads, 2);
  assert.equal(stats.loadErrors, 2);
  assert.equal(stats.states.error, 2);
  assert.deepEqual(stats.errorCodes, { ERR_DECODE: 1, UNKNOWN: 1 });

  await assert.rejects(registry.load('coded'), (err) => err === coded);
  stats = registry.getStats();
  assert.equal(stats.loads, 2, 'cached rejection replay is not a new load attempt');
  assert.equal(stats.loadErrors, 2, 'cached rejection replay does not recount the error');
  assert.deepEqual(stats.errorCodes, { ERR_DECODE: 1, UNKNOWN: 1 }, 'live error entries still grouped once each');

  registry.registerResource('coded', { mime: 'image/png', bytes: new Uint8Array([1]) });
  stats = registry.getStats();
  assert.equal(stats.states.error, 1, 're-registered entry leaves the error state');
  assert.deepEqual(stats.errorCodes, { UNKNOWN: 1 });
  assert.equal(stats.loads, 2, 're-register alone starts no load');
});

test('image-registry getStats counts explicit retries after re-register and releases', async () => {
  let attempt = 0;
  const tm = createTextureManager({ gl: createMockGL() });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('temporary');
      return { image: { width: 1, height: 1 }, width: 1, height: 1 };
    },
  });

  registry.registerResource('retry', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await assert.rejects(registry.load('retry'), /temporary/);
  let stats = registry.getStats();
  assert.equal(stats.loads, 1);
  assert.equal(stats.loadErrors, 1);

  registry.registerResource('retry', { mime: 'image/png', bytes: new Uint8Array([2]) });
  await registry.load('retry');
  stats = registry.getStats();
  assert.equal(stats.loads, 2, 'explicit retry after re-register is a new load');
  assert.equal(stats.loadErrors, 1, 'past failure stays in the cumulative error count');
  assert.equal(stats.states.ready, 1);
  assert.deepEqual(stats.errorCodes, {}, 'live error breakdown clears once the entry recovers');

  assert.equal(registry.release('retry'), true);
  stats = registry.getStats();
  assert.equal(stats.releases, 1);
  assert.equal(stats.resources, 0);
  assert.equal(registry.release('retry'), false, 'unknown release is a no-op');
  assert.equal(registry.getStats().releases, 1, 'no-op release is not counted');

  registry.registerResource('x', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  registry.registerResource('y', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  await registry.load('x');
  registry.releaseAll();
  stats = registry.getStats();
  assert.equal(stats.releases, 3, 'releaseAll counts every live entry it drops');
  assert.equal(stats.resources, 0);
});

test('image-registry getStats observes in-flight invalidation without leaking the recycled texture', async () => {
  const gate = makeDeferred();
  const tm = createTextureManager({ gl: createMockGL() });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      await gate.promise;
      return { image: { width: 2, height: 2 }, width: 2, height: 2 };
    },
  });

  registry.registerResource('slow', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const pending = registry.load('slow');
  registry.releaseAll();
  let stats = registry.getStats();
  assert.equal(stats.resources, 0);
  assert.equal(stats.loads, 1);
  assert.equal(stats.releases, 1);

  gate.resolve();
  await assert.rejects(pending, /released or replaced while loading/);
  stats = registry.getStats();
  assert.equal(stats.loadErrors, 1, 'invalidated late settle is a settled load error');
  assert.equal(tm.getStats().textures, 0, 'late texture was recycled, not leaked');
});

test('glyph-page getStats reports zero blit counters before any blit and keeps alloc accounting intact', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  let stats = page.getStats();
  assert.equal(stats.blits, 0);
  assert.equal(stats.blitBytes, 0);
  assert.equal(stats.allocated, 0);

  page.alloc({ width: 4, height: 3 });
  page.alloc({ width: 2, height: 2 });
  stats = page.getStats();
  assert.equal(stats.allocated, 2);
  assert.equal(stats.allocatedPixels, 16);
  assert.equal(stats.blits, 0, 'alloc alone never counts as a blit');
  assert.equal(stats.blitBytes, 0);
});

test('glyph-page blit counters count successful writes in channels and ignore alloc-only occupancy', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  const pos = page.alloc({ width: 4, height: 4 });

  page.blit({ x: pos.x, y: pos.y, width: 4, height: 4, data: new Uint8Array(16).fill(7) });
  let stats = page.getStats();
  assert.equal(stats.blits, 1);
  assert.equal(stats.blitBytes, 16, 'r8: 4x4x1 channels');
  assert.equal(stats.allocated, 1);
  assert.equal(stats.allocatedPixels, 16, 'blit does not inflate alloc accounting');

  page.blit({ x: pos.x, y: pos.y, width: 2, height: 3, data: new Uint8Array(6).fill(9) });
  stats = page.getStats();
  assert.equal(stats.blits, 2);
  assert.equal(stats.blitBytes, 22);
  assert.equal(page.getPixels()[pos.y * 16 + pos.x], 9, 'overwrite blit still writes pixels (documented no-overlap-check contract)');
});

test('glyph-page blit counters use final-destination bytes under a padded srcWidth stride', () => {
  const page = createGlyphPageAllocator({ width: 10, height: 10, format: 'rgba' });
  page.blit({ x: 1, y: 1, width: 2, height: 3, srcWidth: 5, data: new Uint8Array((3 - 1) * 20 + 8) });
  const stats = page.getStats();
  assert.equal(stats.blits, 1);
  assert.equal(stats.blitBytes, 2 * 3 * 4, 'counts compact destination bytes, not stride padding');
});

test('glyph-page failed blits never count and clear resets blit counters', () => {
  const page = createGlyphPageAllocator({ width: 8, height: 8, format: 'r8' });
  page.blit({ x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(5) });
  assert.equal(page.getStats().blits, 1);
  assert.equal(page.getStats().blitBytes, 4);

  assert.throws(() => page.blit({ x: 7, y: 0, width: 2, height: 1, data: new Uint8Array(2) }), /out of page bounds/);
  assert.throws(() => page.blit({ x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(3) }), /byteLength/);
  assert.throws(() => page.blit({ x: 0, y: 0, width: 4, height: 2, srcWidth: 3, data: new Uint8Array(24) }), /srcWidth/);
  let stats = page.getStats();
  assert.equal(stats.blits, 1, 'throwing blits never increment');
  assert.equal(stats.blitBytes, 4);

  page.clear();
  stats = page.getStats();
  assert.equal(stats.blits, 0, 'clear zeroes blit accounting');
  assert.equal(stats.blitBytes, 0);
  assert.equal(stats.allocated, 0);

  page.blit({ x: 0, y: 0, width: 1, height: 1, data: new Uint8Array([3]) });
  page.reset();
  assert.equal(page.getStats().blits, 0, 'reset mirrors clear for blit accounting');
  assert.equal(page.getStats().blitBytes, 0);
});
