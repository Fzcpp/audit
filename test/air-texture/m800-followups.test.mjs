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

// M800 follow-ups after M774. Each test pins a residual gap the M774/M750
// suites left open (verified by mutation: disabling the fix turns the named
// assertion red).

function assertRestoreError(fn) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, 'ERR_AIR_TEXTURE_ACTIVE_RESTORE');
    assert.match(err.message, /active texture unit restore failed/);
    assert.ok(err.cause && /restore boom/.test(err.cause.message));
    return true;
  });
}

test('M800 texture-manager active-unit restore failure surfaces typed restore error', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  const b = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.getStats().boundTexId, b);

  // Pretend an external unit (3) was active before the manager's bind, and
  // make the restore switch back to it throw.
  gl.getParameter = () => gl.TEXTURE0 + 3;
  const originalActive = gl.activeTexture.bind(gl);
  let activeCalls = 0;
  gl.activeTexture = (unit) => {
    activeCalls += 1;
    if (activeCalls % 2 === 0) throw new Error('restore boom');
    return originalActive(unit);
  };
  gl.bindTexture = () => { throw new Error('bind boom'); };

  // bindTexture: failed active-unit restore surfaces typed restore error.
  assertRestoreError(() => tm.bindTexture(a, 0));
  assert.equal(tm.getStats().boundTexId, b, 'failed bind leaves the previous binding cached');

  assertRestoreError(
    () => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }),
  );
  assert.equal(tm.getStats().textures, 2);
  assert.equal(tm.getCumulativeStats().created, 2);
  assert.ok(gl.textures.slice(2).every((t) => t.deleted), 'failed create handles are deleted');
});

test('M800 texture-manager a throwing restore after a successful bind surfaces typed restore error', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  const b = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.getStats().boundTexId, b);
  const bindsBefore = tm.getCumulativeStats().bindChanges;

  gl.getParameter = () => gl.TEXTURE0 + 3;
  const originalActive = gl.activeTexture.bind(gl);
  let activeCalls = 0;
  gl.activeTexture = (unit) => {
    activeCalls += 1;
    if (activeCalls === 2) throw new Error('restore boom');
    return originalActive(unit);
  };

  assertRestoreError(() => tm.bindTexture(a, 0));
  assert.equal(tm.getCumulativeStats().bindChanges, bindsBefore + 1);
  assert.equal(gl.activeUnit, 0, 'GL stayed on the target unit when the restore switch failed');

  // The next bind re-queries the active unit instead of trusting stale
  // known-active tracking, and completes normally.
  gl.activeTexture = originalActive;
  gl.getParameter = () => gl.TEXTURE0;
  assert.equal(tm.bindTexture(b, 0), true);
  assert.equal(tm.getStats().boundTexId, b);
});

test('M800 registry/uploader a throwing textureManager.release getter cannot wedge lifecycle', async () => {
  // Registry explicit release: identical contract to a throwing release
  // call (M750) — the getter failure surfaces, entry stays retryable.
  let mode = 'throw-getter';
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return 'texG'; },
      get release() {
        if (mode === 'throw-getter') throw new Error('release getter boom');
        return () => {};
      },
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('r');
  assert.equal(registry.getState('r'), 'ready');

  assert.throws(() => registry.release('r'), /release getter boom/);
  assert.equal(registry.has('r'), true, 'getter failure leaves the entry intact like a throwing release');
  assert.equal(registry.getState('r'), 'ready');
  assert.equal(registry.get('r'), 'texG');
  assert.equal(registry.getStats().releases, 0);

  // Replacement: the new entry stays installed (M774 semantics) even when
  // the displaced release cannot be read.
  assert.throws(
    () => registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) }),
    /release getter boom/,
  );
  assert.equal(registry.has('r'), true);
  assert.equal(registry.getState('r'), 'registered');

  mode = 'ok';
  assert.equal(await registry.load('r'), 'texG');
  assert.equal(registry.release('r'), true);
  assert.equal(registry.has('r'), false);

  // Best-effort settle paths survive a falsy getter throw without masking
  // the load outcome (M750 contract).
  const reg2 = createImageRegistry({
    textureManager: {
      createTexture() { return 'texS'; },
      get release() { throw null; },
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  reg2.registerResource('s', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const pending = reg2.load('s');
  reg2.releaseAll();
  let stale;
  try {
    await pending;
  } catch (err) {
    stale = err;
  }
  assert.equal(stale.code, 'ERR_AIR_TEXTURE_RELEASE_FAILED', 'release failure surfaces typed error instead of being swallowed');
  assert.equal(reg2.has('s'), false);

  // Uploader: ADR-037 propagates release getter failures while dropEntry's finally unpublishes.
  const hostileManager = fakeManager();
  Object.defineProperty(hostileManager, 'release', {
    get() { throw new Error('release getter boom'); },
  });
  const uploader = createImageResourceUploader({ textureManager: hostileManager });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });
  uploader.upload('b.png', { width: 2, height: 2, source: {} });
  assert.throws(() => uploader.release('a.png'), /release getter boom/);
  assert.equal(uploader.has('a.png'), false, 'dropEntry finally unpublishes the released entry');
  assert.throws(() => uploader.releaseAll(), /release getter boom/);
  assert.equal(uploader.has('b.png'), false, 'releaseAll drops the entry even when release getter throws');
  assert.equal(uploader.getStats().entries, 0);
  assert.equal(uploader.getStats().releases, 2);
});

test('M800 registry re-register snapshots descriptor fields before displacing the entry', async () => {
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return 'texD'; },
      release() {},
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });
  registry.registerResource('r', { source: {}, width: 2, height: 2 });
  await registry.load('r');
  assert.equal(registry.getState('r'), 'ready');
  assert.equal(registry.get('r'), 'texD');

  // Every descriptor field getter must fail the re-registration without
  // touching the live ready entry.
  for (const key of ['mime', 'bytes', 'source', 'width', 'height', 'format', 'filter', 'wrap']) {
    const descriptor = { source: {}, width: 2, height: 2 };
    Object.defineProperty(descriptor, key, {
      get() { throw new Error(`${key} getter boom`); },
    });
    assert.throws(() => registry.registerResource('r', descriptor), new RegExp(`${key} getter boom`));
    assert.equal(registry.has('r'), true, `throwing ${key} getter keeps the entry`);
    assert.equal(registry.getState('r'), 'ready', `throwing ${key} getter keeps the ready state`);
    assert.equal(registry.get('r'), 'texD', `throwing ${key} getter keeps the texId`);
  }

  // Fresh id with a valid descriptor still registers and loads afterwards.
  registry.registerResource('fresh', { source: {}, width: 2, height: 2 });
  assert.equal(await registry.load('fresh'), 'texD');
  assert.equal(registry.getState('fresh'), 'ready');

  // Clean re-register returns the id and displaces the old texture.
  assert.equal(registry.registerResource('r', { source: {}, width: 2, height: 2 }), 'r');
  assert.equal(registry.getState('r'), 'registered');
  assert.equal(registry.get('r'), null);
});
