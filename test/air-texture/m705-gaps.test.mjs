import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, makeDeferred } from './helpers.mjs';

async function settlesRejected(promise) {
  let rejected = false;
  try {
    await promise;
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true);
}

function errorEntryCount(errorCodes) {
  return Object.values(errorCodes).reduce((sum, count) => sum + count, 0);
}

test('image-registry normalizes falsy thrown values so error state reconciles with stats', async () => {
  const tm = createTextureManager({ gl: createMockGL() });
  const thrown = [null, undefined, '', 0, false];
  let index = 0;
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      throw thrown[index];
    },
  });

  for (let i = 0; i < thrown.length; i += 1) {
    index = i;
    registry.registerResource(`falsy-${i}`, { mime: 'image/png', bytes: new Uint8Array([i]) });
    await settlesRejected(registry.load(`falsy-${i}`));
    const error = registry.getError(`falsy-${i}`);
    assert.ok(error instanceof Error, `falsy throw #${i} must surface as an Error`);
    assert.match(error.message, /falsy value/);
    assert.equal(registry.getState(`falsy-${i}`), 'error');
  }

  let stats = registry.getStats();
  assert.equal(stats.resources, 5);
  assert.equal(stats.states.error, 5);
  assert.equal(stats.loads, 5);
  assert.equal(stats.loadErrors, 5);
  assert.deepEqual(stats.errorCodes, { UNKNOWN: 5 });
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error, 'errorCodes sum reconciles with states.error');

  const cachedError = registry.getError('falsy-0');
  await settlesRejected(registry.load('falsy-0'));
  stats = registry.getStats();
  assert.equal(stats.loads, 5, 'cached rejection replay is not a new load attempt');
  assert.equal(stats.loadErrors, 5, 'cached rejection replay does not recount the error');
  assert.equal(registry.getError('falsy-0'), cachedError, 'normalized error is stable across cached replays');
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);
});

test('image-registry errorCodes maps non-string and empty codes to UNKNOWN', async () => {
  const tm = createTextureManager({ gl: createMockGL() });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (bytes) => {
      const err = new Error(`decode failure ${bytes[0]}`);
      if (bytes[0] === 1) err.code = 42;
      if (bytes[0] === 2) err.code = '';
      if (bytes[0] === 3) err.code = 'ERR_CORRUPT';
      throw err;
    },
  });

  for (let i = 1; i <= 3; i += 1) {
    registry.registerResource(`coded-${i}`, { mime: 'image/png', bytes: new Uint8Array([i]) });
    await settlesRejected(registry.load(`coded-${i}`));
  }

  const stats = registry.getStats();
  assert.equal(stats.states.error, 3);
  assert.deepEqual(stats.errorCodes, { UNKNOWN: 2, ERR_CORRUPT: 1 });
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);

  registry.release('coded-1');
  const after = registry.getStats();
  assert.equal(after.states.error, 2);
  assert.deepEqual(after.errorCodes, { UNKNOWN: 1, ERR_CORRUPT: 1 }, 'live breakdown drops released error entries');
  assert.equal(after.loadErrors, 3, 'cumulative settled failures survive release');
  assert.equal(after.releases, 1);
});

function createRegistryMockGL() {
  const gl = createMockGL();
  gl.isEnabled = () => false;
  return gl;
}

test('image-registry keeps a replacement ready when its stale in-flight load fails later', async () => {
  const tm = createTextureManager({ gl: createRegistryMockGL() });
  const slowGate = makeDeferred();
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async (bytes) => {
      if (bytes[0] === 1) {
        await slowGate.promise;
        return { image: { width: 2, height: 2 }, width: 2, height: 2 };
      }
      return { image: { width: 3, height: 3 }, width: 3, height: 3 };
    },
  });

  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const staleLoad = registry.load('r');
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([2]) });
  const freshTex = await registry.load('r');
  assert.equal(registry.getState('r'), 'ready');
  assert.equal(registry.get('r'), freshTex);

  slowGate.resolve();
  await settlesRejected(staleLoad);

  const stats = registry.getStats();
  assert.equal(registry.getState('r'), 'ready', 'stale failure must not clobber the replacement entry');
  assert.equal(registry.get('r'), freshTex);
  assert.equal(tm.getStats().textures, 1, 'stale load texture is released');
  assert.equal(tm.getStats().totalTextureBytes, 3 * 3 * 4);
  assert.equal(stats.resources, 1);
  assert.equal(stats.states.ready, 1);
  assert.equal(stats.states.error, 0);
  assert.deepEqual(stats.errorCodes, {}, 'stale failure is not a live error entry');
  assert.equal(stats.loads, 2);
  assert.equal(stats.loadErrors, 1, 'settled stale rejection is counted as a load error');
  assert.equal(stats.releases, 0, 'internal recycle is not an explicit resource release');
});

test('texture manager getFormatStats empty shape leaves pinned stats shapes untouched', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 100 });

  assert.deepEqual(tm.getFormatStats(), {
    textures: 0,
    totalTextureBytes: 0,
    formats: {
      rgba8: { textures: 0, bytes: 0 },
      r8: { textures: 0, bytes: 0 },
      rgba32f: { textures: 0, bytes: 0 },
    },
    refCounts: {},
  });

  assert.deepEqual(Object.keys(tm.getStats()).sort(), [
    'boundTexId', 'lastBindChanges', 'textures', 'totalTextureBytes', 'uploadBytes', 'uploads',
  ]);
  assert.deepEqual(Object.keys(tm.getCumulativeStats()).sort(), [
    'bindChanges', 'budgetRejections', 'created', 'peakTextureBytes', 'released',
    'suppressedBinds', 'suppressedBindsFrame', 'texParameteriIssued', 'texParameteriSuppressed', 'uploadBytes', 'uploads',
  ]);
  assert.deepEqual(Object.keys(tm.getBudgetStats()).sort(), [
    'budgetRejections', 'maxTextureBytes', 'peakTextureBytes', 'remainingTextureBytes',
    'textures', 'totalTextureBytes',
  ]);
});

test('texture manager getFormatStats tracks per-format bytes and refcount histogram across lifecycle', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 200 });

  const rgba = tm.createTexture({ key: 'tile', width: 4, height: 3 });
  const r8 = tm.createTexture({ width: 2, height: 2, format: 'r8' });
  const f32 = tm.createTexture({ width: 2, height: 2, format: 'rgba32f' });
  assert.equal(tm.createTexture({ key: 'tile', width: 4, height: 3 }), rgba, 'key dedupe reuses the texture');
  tm.acquire(r8);

  let stats = tm.getFormatStats();
  assert.equal(stats.textures, 3);
  assert.equal(stats.totalTextureBytes, 4 * 3 * 4 + 2 * 2 * 1 + 2 * 2 * 16);
  assert.deepEqual(stats.formats, {
    rgba8: { textures: 1, bytes: 48 },
    r8: { textures: 1, bytes: 4 },
    rgba32f: { textures: 1, bytes: 64 },
  });
  assert.deepEqual(stats.refCounts, { 1: 1, 2: 2 });

  tm.updateSubTexture(r8, { x: 0, y: 0, width: 1, height: 1, data: new Uint8Array(1) });
  assert.deepEqual(tm.getFormatStats(), stats, 'in-place sub-updates do not change format footprint');

  stats.formats.rgba8.textures = 99;
  stats.refCounts['1'] = 99;
  assert.deepEqual(tm.getFormatStats().formats.rgba8, { textures: 1, bytes: 48 }, 'returned snapshot is detached');
  assert.deepEqual(tm.getFormatStats().refCounts, { 1: 1, 2: 2 });

  assert.equal(tm.release(rgba), false, 'partial refcount release keeps the texture');
  assert.deepEqual(tm.getFormatStats().refCounts, { 1: 2, 2: 1 });
  assert.equal(tm.release('tile'), true);
  stats = tm.getFormatStats();
  assert.equal(stats.textures, 2);
  assert.equal(stats.totalTextureBytes, 4 + 64);
  assert.deepEqual(stats.formats.rgba8, { textures: 0, bytes: 0 });
  assert.deepEqual(stats.refCounts, { 1: 1, 2: 1 });

  assert.throws(() => tm.createTexture({ width: 20, height: 20 }), /budget exceeded/);
  assert.deepEqual(tm.getFormatStats(), stats, 'budget rejection never shows up in live format stats');

  assert.equal(tm.release(r8), false);
  assert.equal(tm.release(r8), true);
  stats = tm.getFormatStats();
  assert.equal(stats.textures, 1);
  assert.deepEqual(stats.formats.r8, { textures: 0, bytes: 0 });
  assert.deepEqual(stats.formats.rgba32f, { textures: 1, bytes: 64 });
  assert.deepEqual(stats.refCounts, { 1: 1 });
  assert.equal(tm.getTextureInfo(f32).format, 'rgba32f');

  tm.destroyAll();
  assert.deepEqual(tm.getFormatStats(), {
    textures: 0,
    totalTextureBytes: 0,
    formats: {
      rgba8: { textures: 0, bytes: 0 },
      r8: { textures: 0, bytes: 0 },
      rgba32f: { textures: 0, bytes: 0 },
    },
    refCounts: {},
  });
});
