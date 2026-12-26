import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { GL, createMockGL } from './helpers.mjs';

function dirtyUnpackState(gl) {
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 1);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
}

function assertUploadUnpackNormalized(upload) {
  assert.deepEqual(upload.unpack, {
    alignment: 1,
    skipPixels: 0,
    skipRows: 0,
    flipY: false,
    premultiplyAlpha: false,
  });
}

test('P1-1 updateSubTexture uploads on unit 0 even when external code left TEXTURE3 active', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 8, height: 8, format: 'r8' });
  const handle = tm.getTextureHandle(a);
  const externalTex = { external: true };
  gl.activeTexture(GL.TEXTURE0 + 3);
  gl.bindTexture(GL.TEXTURE_2D, externalTex);
  gl.resetCalls();

  const patched = tm.updateSubTexture(a, { x: 2, y: 2, width: 2, height: 2, data: new Uint8Array([1, 2, 3, 4]) });

  assert.equal(patched, 4);
  assert.equal(gl.boundByUnit.get(3), externalTex, 'external texture on unit 3 must not be overwritten');
  assert.equal(gl.boundByUnit.get(0), handle, 'target texture bound on unit 0');
  assert.equal(gl.activeUnit, 3, 'external active unit restored');
  const upload = gl.callsTo('texSubImage2D').at(-1);
  assert.equal(upload.activeUnit, 0, 'texSubImage2D executed with unit 0 active');
  assert.deepEqual(Array.from(handle.backing.subarray(2 * 8 + 2, 2 * 8 + 4)), [1, 2]);
  assert.deepEqual(Array.from(handle.backing.subarray(3 * 8 + 2, 3 * 8 + 4)), [3, 4]);
  assert.equal(handle.uploadedBytes, 4);
  assert.equal(tm.getStats().uploadBytes, 4);
  assert.equal(tm.getStats().boundTexId, a);
});

test('P1-1 createTexture binds, allocates and uploads on unit 0 and restores external active unit 3', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const existingUiTex = { ui: true };
  gl.bindTexture(GL.TEXTURE_2D, existingUiTex);
  gl.activeTexture(GL.TEXTURE0 + 3);
  const externalTex = { external: true };
  gl.bindTexture(GL.TEXTURE_2D, externalTex);
  gl.resetCalls();

  const texId = tm.createTexture({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(5) });
  const handle = tm.getTextureHandle(texId);

  assert.equal(gl.boundByUnit.get(0), handle, 'new texture actually bound on unit 0');
  assert.equal(gl.boundByUnit.get(3), externalTex, 'external unit 3 texture untouched');
  assert.equal(gl.activeUnit, 3, 'active unit restored after createTexture');
  assert.equal(handle.storage.width, 4);
  assert.equal(handle.uploadedBytes, 64);
  assert.equal(tm.getStats().boundTexId, texId, 'boundTexId matches real unit 0 binding');
  assert.equal(gl.callsTo('texStorage2D')[0].activeUnit, 0);
  assert.equal(gl.callsTo('texParameteri').every((c) => c.activeUnit === 0), true);
  assert.equal(gl.callsTo('texSubImage2D')[0].activeUnit, 0);
  assert.deepEqual(Array.from(handle.backing.subarray(0, 4)), [5, 5, 5, 5]);

  gl.resetCalls();
  const empty = tm.createTexture({ width: 2, height: 2 });
  assert.equal(gl.activeUnit, 3, 'active unit restored after data-less createTexture');
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(empty));
  assert.equal(gl.boundByUnit.get(3), externalTex);
  assert.equal(tm.getStats().boundTexId, empty);
  assert.equal(gl.callsTo('texStorage2D')[0].activeUnit, 0);
});

test('P1-1 bindTexture binds on requested unit, keeps per-unit dedupe and restores external active unit', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2 });
  const b = tm.createTexture({ width: 2, height: 2 });
  gl.activeTexture(GL.TEXTURE0 + 4);
  const externalTex = { external: true };
  gl.bindTexture(GL.TEXTURE_2D, externalTex);
  gl.resetCalls();

  assert.equal(tm.bindTexture(a, 0), true);
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(a));
  assert.equal(gl.activeUnit, 4, 'restored to actual previous active unit 4');
  assert.equal(tm.getStats().boundTexId, a);
  assert.equal(gl.callsTo('bindTexture').length, 1);
  assert.equal(gl.callsTo('bindTexture')[0].activeUnit, 0);

  assert.equal(tm.bindTexture(a, 0), false);
  assert.equal(tm.bindTexture(a), false, 'default unit 0 hits the same cache entry');
  assert.equal(gl.callsTo('bindTexture').length, 1);

  assert.equal(tm.bindTexture(b, 2), true);
  assert.equal(gl.boundByUnit.get(2), tm.getTextureHandle(b));
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(a), 'unit 0 binding untouched by unit 2 bind');
  assert.equal(gl.boundByUnit.get(4), externalTex, 'external unit 4 binding untouched');
  assert.equal(gl.activeUnit, 4);
  assert.equal(tm.getStats().boundTexId, a, 'non-zero unit bind must not change unit 0 boundTexId');
  assert.equal(gl.callsTo('bindTexture').length, 2);
  assert.equal(gl.callsTo('bindTexture')[1].activeUnit, 2);
});

test('P1-1 active unit restored and bind cache untouched when gl.bindTexture throws', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2 });
  gl.activeTexture(GL.TEXTURE0 + 4);
  const originalBind = gl.bindTexture;
  gl.bindTexture = function throwingBind() {
    throw new Error('simulated bind failure');
  };
  try {
    assert.throws(() => tm.bindTexture(a, 5), /simulated bind failure/);
    assert.equal(gl.activeUnit, 4, 'external active unit restored in finally');
    assert.equal(tm.getStats().boundTexId, a);
  } finally {
    gl.bindTexture = originalBind;
  }

  gl.resetCalls();
  assert.equal(tm.bindTexture(a, 5), true, 'failed bind was not cached as applied');
  assert.equal(gl.callsTo('bindTexture').length, 1);
  assert.equal(gl.boundByUnit.get(5), tm.getTextureHandle(a));
  assert.equal(gl.activeUnit, 4);
});

test('P1-1 active unit restored and stats untouched when gl.texSubImage2D throws', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 4, height: 4 });
  gl.activeTexture(GL.TEXTURE0 + 3);
  const originalSub = gl.texSubImage2D;
  gl.texSubImage2D = function failingSub() {
    throw new Error('simulated upload failure');
  };
  tm.resetFrameCounters();
  try {
    assert.throws(
      () => tm.updateSubTexture(a, { x: 0, y: 0, width: 1, height: 1, data: new Uint8Array(4) }),
      /simulated upload failure/,
    );
  } finally {
    gl.texSubImage2D = originalSub;
  }
  assert.equal(gl.activeUnit, 3, 'external active unit restored in finally');
  assert.equal(tm.getStats().uploadBytes, 0);
  assert.equal(tm.getStats().uploads, 0);
});

test('P1-2 createTexture resets UNPACK_SKIP_PIXELS/ROWS, FLIP_Y, PREMULTIPLY_ALPHA and ALIGNMENT before data upload', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  dirtyUnpackState(gl);
  gl.resetCalls();

  const texId = tm.createTexture({ width: 2, height: 2, format: 'rgba8', data: new Uint8Array(16).fill(4) });
  const upload = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(upload.mode, 'pixels');
  assertUploadUnpackNormalized(upload);

  const subIndex = gl.calls.findIndex((c) => c.method === 'texSubImage2D');
  assert.ok(subIndex > 0);
  const pixelStoreBefore = gl.calls.slice(0, subIndex).filter((c) => c.method === 'pixelStorei');
  for (const [pname, value] of [
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [GL.UNPACK_ALIGNMENT, 1],
  ]) {
    const lastForParam = pixelStoreBefore.filter((c) => c.args[0] === pname).at(-1);
    assert.ok(lastForParam, `pixelStorei(${String(pname)}) emitted before texSubImage2D`);
    assert.equal(lastForParam.args[1], value);
  }
});

test('P1-2 createTexture source upload and updateSubTexture data/source uploads reset unpack state', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  dirtyUnpackState(gl);
  gl.resetCalls();

  const srcTex = tm.createTexture({ width: 2, height: 2, source: { width: 2, height: 2, native: true } });
  const srcUpload = tm.getTextureHandle(srcTex).subUploads.at(-1);
  assert.equal(srcUpload.mode, 'source');
  assertUploadUnpackNormalized(srcUpload);

  dirtyUnpackState(gl);
  gl.resetCalls();
  tm.updateSubTexture(srcTex, { x: 1, y: 1, width: 1, height: 1, data: new Uint8Array(4).fill(8) });
  const dataUpload = tm.getTextureHandle(srcTex).subUploads.at(-1);
  assert.equal(dataUpload.mode, 'pixels');
  assertUploadUnpackNormalized(dataUpload);
  const skipCalls = gl.callsTo('pixelStorei')
    .filter((c) => c.args[0] === GL.UNPACK_SKIP_PIXELS || c.args[0] === GL.UNPACK_SKIP_ROWS);
  assert.equal(skipCalls.length, 2);
  assert.ok(skipCalls.every((c) => c.args[1] === 0), 'no non-zero skip emitted');

  dirtyUnpackState(gl);
  gl.resetCalls();
  tm.updateSubTexture(srcTex, { x: 0, y: 0, width: 2, height: 2, source: { __raw: { width: 2, height: 2, native: true } } });
  const rawUpload = tm.getTextureHandle(srcTex).subUploads.at(-1);
  assert.equal(rawUpload.mode, 'source');
  assert.equal(rawUpload.source.native, true, 'wx wrapper unwrapped to __raw');
  assertUploadUnpackNormalized(rawUpload);
});

test('P2-1 invalidateBindCache leaves unit state unknown: bindTexture(null) issues real unbind and clears boundTexId', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2 });
  assert.equal(tm.getStats().boundTexId, a);

  tm.invalidateBindCache();
  assert.equal(tm.getStats().boundTexId, null, 'invalidate resets boundTexId for unknown unit 0 state');

  gl.resetCalls();
  assert.equal(tm.bindTexture(null, 0), true, 'unbind is not deduped against unknown unit 0');
  assert.equal(gl.callsTo('bindTexture').length, 1);
  assert.equal(gl.callsTo('bindTexture')[0].args[0], GL.TEXTURE_2D);
  assert.equal(gl.callsTo('bindTexture')[0].args[1], null);
  assert.equal(gl.callsTo('bindTexture')[0].activeUnit, 0);
  assert.equal(gl.boundByUnit.get(0), null);
  assert.equal(tm.getStats().boundTexId, null);

  assert.equal(tm.bindTexture(null), false, 'after an explicit unbind unit 0 is known null');
  assert.equal(gl.callsTo('bindTexture').length, 1);
});

test('P2-1 after external direct bind on unit 0, invalidateBindCache forces the next manager bind to execute', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2 });
  const externalTex = { external: true };
  gl.bindTexture(GL.TEXTURE_2D, externalTex);
  assert.equal(gl.boundByUnit.get(0), externalTex);

  tm.invalidateBindCache();
  assert.equal(tm.getStats().boundTexId, null);
  gl.resetCalls();
  assert.equal(tm.bindTexture(a), true);
  assert.equal(gl.callsTo('bindTexture').length, 1);
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(a));
  assert.equal(tm.getStats().boundTexId, a);

  tm.invalidateBindCache();
  gl.resetCalls();
  assert.equal(tm.bindTexture(null), true);
  assert.equal(gl.boundByUnit.get(0), null);
  assert.equal(gl.callsTo('bindTexture').length, 1);
});

test('P2-1 updateSubTexture after external state change rebinds explicitly on unit 0', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 4, height: 4 });
  const externalTex = { external: true };
  gl.bindTexture(GL.TEXTURE_2D, externalTex);
  tm.invalidateBindCache();
  gl.resetCalls();

  tm.updateSubTexture(a, { x: 1, y: 1, width: 1, height: 1, data: new Uint8Array([9, 8, 7, 6]) });

  assert.equal(gl.callsTo('bindTexture').length, 1);
  assert.equal(gl.callsTo('bindTexture')[0].args[1], tm.getTextureHandle(a));
  assert.equal(gl.callsTo('bindTexture')[0].activeUnit, 0);
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(a));
  assert.equal(tm.getStats().boundTexId, a);
  assert.deepEqual(Array.from(tm.getTextureHandle(a).backing.subarray(20, 24)), [9, 8, 7, 6]);
});

test('P2-1 fresh manager does not seed unit 0 as known-empty and destroyAll leaves caches unknown', () => {
  const gl = createMockGL();
  const externalTex = { external: true };
  gl.bindTexture(GL.TEXTURE_2D, externalTex);
  const tm = createTextureManager({ gl });
  assert.equal(tm.getStats().boundTexId, null);

  gl.resetCalls();
  assert.equal(tm.bindTexture(null, 0), true, 'null bind executes against pre-existing external binding');
  assert.equal(gl.callsTo('bindTexture').length, 1);
  assert.equal(gl.boundByUnit.get(0), null);

  const b = tm.createTexture({ width: 2, height: 2 });
  assert.equal(tm.getStats().boundTexId, b);
  tm.destroyAll();
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(tm.getStats().boundTexId, null);
  assert.equal(tm.has(b), false);

  gl.resetCalls();
  const c = tm.createTexture({ width: 2, height: 2 });
  assert.equal(gl.callsTo('bindTexture').length, 1, 'createTexture binds explicitly after destroyAll');
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(c));
  assert.equal(tm.getStats().boundTexId, c);
});

test('P2-2 rgba32f requires Float32Array and rgba8/r8 require Uint8Array/Uint8ClampedArray before any GL call', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  assert.throws(
    () => tm.createTexture({ width: 1, height: 1, format: 'rgba32f', data: new Uint8Array(16).fill(1) }),
    (err) => err instanceof TypeError
      && err.code === 'ERR_AIR_TEXTURE_DATA_TYPE'
      && err.expected === 'Float32Array'
      && err.actual === 'Uint8Array'
      && /Float32Array/.test(err.message),
  );
  assert.equal(gl.callsTo('createTexture').length, 0, 'type validation happens before gl.createTexture');
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().uploadBytes, 0);
  assert.equal(tm.getStats().uploads, 0);

  assert.throws(
    () => tm.createTexture({ width: 1, height: 1, format: 'rgba8', data: new Float32Array(4) }),
    (err) => err instanceof TypeError && err.code === 'ERR_AIR_TEXTURE_DATA_TYPE' && /Uint8Array/.test(err.message),
  );
  assert.throws(
    () => tm.createTexture({ width: 1, height: 1, format: 'r8', data: new Int8Array(1) }),
    (err) => err instanceof TypeError && err.code === 'ERR_AIR_TEXTURE_DATA_TYPE',
  );
  assert.throws(
    () => tm.createTexture({ width: 1, height: 1, data: [1, 2, 3, 4] }),
    (err) => err instanceof TypeError && err.code === 'ERR_AIR_TEXTURE_DATA_TYPE' && err.actual === 'Array',
  );
  assert.throws(
    () => tm.createTexture({ width: 1, height: 1, format: 'rgba32f', data: new ArrayBuffer(10) }),
    (err) => err instanceof RangeError && err.code === 'ERR_AIR_TEXTURE_DATA_LENGTH',
  );
  assert.equal(gl.callsTo('createTexture').length, 0);
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().uploadBytes, 0);

  const clamped = tm.createTexture({ width: 1, height: 2, data: new Uint8ClampedArray(8).fill(9) });
  assert.ok(tm.has(clamped));
  const fromBuffer = tm.createTexture({ width: 1, height: 1, format: 'rgba32f', data: new Float32Array([1, 2, 3, 4]).buffer });
  const upload = gl.callsTo('texSubImage2D').at(-1).args[8];
  assert.ok(upload instanceof Float32Array);
  assert.deepEqual(Array.from(upload), [1, 2, 3, 4]);
  assert.equal(tm.getStats().uploads, 2);
  assert.equal(tm.getStats().uploadBytes, 8 + 16);
});

test('P2-2 typed array views with byteOffset pass through unchanged and mismatches never count as uploads', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const backing = new Uint8Array(24).fill(7);
  const view = backing.subarray(8, 24);
  const id = tm.createTexture({ width: 2, height: 2, data: view });
  assert.equal(gl.callsTo('texSubImage2D').at(-1).args[8], view);
  assert.equal(tm.getStats().uploadBytes, 16);

  const f32 = tm.createTexture({ width: 1, height: 1, format: 'rgba32f' });
  tm.resetFrameCounters();
  gl.resetCalls();
  assert.throws(
    () => tm.updateSubTexture(f32, { x: 0, y: 0, width: 1, height: 1, data: new Uint8Array(16).fill(1) }),
    (err) => err instanceof TypeError && err.code === 'ERR_AIR_TEXTURE_DATA_TYPE' && /Float32Array/.test(err.message),
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  assert.equal(gl.callsTo('bindTexture').length, 0);
  assert.equal(tm.getStats().uploadBytes, 0);
  assert.equal(tm.getStats().uploads, 0);

  const rgba = tm.createTexture({ width: 2, height: 2 });
  assert.ok(tm.has(rgba));
  tm.resetFrameCounters();
  gl.resetCalls();
  assert.throws(
    () => tm.updateSubTexture(rgba, { x: 0, y: 0, width: 1, height: 1, data: new Float32Array(4) }),
    (err) => err instanceof TypeError && err.code === 'ERR_AIR_TEXTURE_DATA_TYPE' && /Uint8Array/.test(err.message),
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  assert.equal(tm.getStats().uploadBytes, 0);

  const fview = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]).subarray(4, 8);
  tm.updateSubTexture(f32, { x: 0, y: 0, width: 1, height: 1, data: fview });
  assert.equal(gl.callsTo('texSubImage2D').at(-1).args[8], fview);
  assert.equal(tm.getStats().uploadBytes, 16);
  assert.equal(tm.getStats().uploads, 1);
});

test('P2-3 key dedup validates width, height, format, filter and wrap and bumps refCount only after validation', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const first = tm.createTexture({ key: 'atlas', width: 4, height: 4, format: 'r8', filter: 'nearest', wrap: 'repeat' });

  const expectations = [
    [{ width: 8, height: 4, format: 'r8', filter: 'nearest', wrap: 'repeat' }, 'width', /width/],
    [{ width: 4, height: 8, format: 'r8', filter: 'nearest', wrap: 'repeat' }, 'height', /height/],
    [{ width: 4, height: 4, format: 'rgba8', filter: 'nearest', wrap: 'repeat' }, 'format', /format/],
    [{ width: 4, height: 4, format: 'r8', filter: 'linear', wrap: 'repeat' }, 'filter', /filter/],
    [{ width: 4, height: 4, format: 'r8', filter: 'nearest', wrap: 'clamp' }, 'wrap', /wrap/],
  ];
  for (const [opts, field, pattern] of expectations) {
    assert.throws(
      () => tm.createTexture({ key: 'atlas', ...opts }),
      (err) => err.code === 'ERR_AIR_TEXTURE_KEY_MISMATCH' && err.field === field && pattern.test(err.message),
    );
  }
  assert.throws(
    () => tm.createTexture({ key: 'atlas', width: 0, height: 4, format: 'r8', filter: 'nearest', wrap: 'repeat' }),
    /width/,
  );
  assert.equal(tm.getTextureInfo(first).refCount, 1, 'failed dedup hits never bump refCount');
  assert.equal(tm.getStats().textures, 1);
  assert.equal(gl.callsTo('texStorage2D').length, 1);

  const second = tm.createTexture({ key: 'atlas', width: 4, height: 4, format: 'r8', filter: 'nearest', wrap: 'repeat' });
  assert.equal(second, first);
  assert.equal(tm.getTextureInfo(first).refCount, 2);

  const d1 = tm.createTexture({ key: 'defaulted', width: 2, height: 2 });
  const d2 = tm.createTexture({ key: 'defaulted', width: 2, height: 2, format: 'rgba8', filter: 'linear', wrap: 'clamp' });
  assert.equal(d1, d2, 'defaulted parameters compare by resolved values');
  assert.equal(tm.getTextureInfo(d1).refCount, 2);
  assert.throws(
    () => tm.createTexture({ key: 'defaulted', width: 2, height: 2, format: 'rgba8', filter: 'nearest' }),
    (err) => err.code === 'ERR_AIR_TEXTURE_KEY_MISMATCH' && err.field === 'filter',
  );
  assert.equal(tm.getTextureInfo(d1).refCount, 2);
});

test('P2-3 rgba32f key dedup resolves default NEAREST filter consistently', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ key: 'f32', width: 1, height: 1, format: 'rgba32f' });
  const b = tm.createTexture({ key: 'f32', width: 1, height: 1, format: 'rgba32f', filter: 'nearest', wrap: 'clamp' });
  assert.equal(a, b);
  assert.throws(
    () => tm.createTexture({ key: 'f32', width: 1, height: 1, format: 'rgba32f', filter: 'linear' }),
    (err) => err.code === 'ERR_AIR_TEXTURE_KEY_MISMATCH' && err.field === 'filter',
  );
  assert.equal(tm.getTextureInfo(a).refCount, 2);
});
