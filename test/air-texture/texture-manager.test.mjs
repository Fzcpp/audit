import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { GL, createMockGL } from './helpers.mjs';

test('createTexture uses immutable texStorage2D and 9-arg texSubImage2D with byte accounting', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const data = new Uint8Array(4 * 3 * 4).fill(7);

  const texId = tm.createTexture({ width: 4, height: 3, data });

  assert.ok(Number.isInteger(texId) && texId > 0);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.deepEqual(gl.callsTo('texStorage2D')[0].args, [GL.TEXTURE_2D, 1, GL.RGBA8, 4, 3]);

  const subs = gl.callsTo('texSubImage2D');
  assert.equal(subs.length, 1);
  assert.equal(subs[0].args.length, 9);
  assert.deepEqual(subs[0].args.slice(0, 8), [GL.TEXTURE_2D, 0, 0, 0, 4, 3, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(subs[0].args[8], data);
  assert.equal(gl.callsTo('texImage2D').length, 0);

  const stats = tm.getStats();
  assert.deepEqual(Object.keys(stats).sort(), [
    'boundTexId', 'lastBindChanges', 'textures', 'totalTextureBytes', 'uploadBytes', 'uploads',
  ]);
  assert.equal(stats.textures, 1);
  assert.equal(stats.uploadBytes, 48);
  assert.equal(stats.uploads, 1);
  assert.equal(stats.totalTextureBytes, 48);
});

test('default parameters are CLAMP_TO_EDGE, LINEAR and rgba8', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 2, height: 2 });

  const h = tm.getTextureHandle(texId);
  assert.equal(h.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(h.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(h.params[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
  assert.equal(h.params[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE);
  assert.equal(h.storage.internalformat, GL.RGBA8);
  assert.equal(tm.getStats().totalTextureBytes, 16);
  assert.equal(tm.getStats().uploadBytes, 0, 'no upload when data omitted');
  assert.equal(tm.getStats().uploads, 0);
});

test('filter and wrap options map to NEAREST, LINEAR, CLAMP_TO_EDGE, REPEAT', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 4, height: 4, filter: 'nearest', wrap: 'repeat' });
  const ha = tm.getTextureHandle(a);
  assert.equal(ha.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(ha.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(ha.params[GL.TEXTURE_WRAP_S], GL.REPEAT);
  assert.equal(ha.params[GL.TEXTURE_WRAP_T], GL.REPEAT);

  assert.throws(() => tm.createTexture({ width: 1, height: 1, filter: 'mipmap' }), /filter/);
  assert.throws(() => tm.createTexture({ width: 1, height: 1, wrap: 'mirror' }), /wrap/);
  assert.throws(() => tm.createTexture({ width: 1, height: 1, format: 'rgb8' }), /format/);
});

test('r8 sets pixelStorei(UNPACK_ALIGNMENT, 1) and uses R8 internalFormat + RED format with exact 1-byte stride', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  // 3x2 R8 rows are 3 bytes each: if alignment stayed 4, row 1 would read from byte 4 instead of byte 3.
  const data = new Uint8Array([10, 20, 30, 40, 50, 60]);
  const texId = tm.createTexture({ width: 3, height: 2, format: 'r8', data });
  const h = tm.getTextureHandle(texId);

  assert.equal(h.storage.internalformat, GL.R8);
  const sub = gl.callsTo('texSubImage2D')[0].args;
  assert.equal(sub[6], GL.RED);
  assert.equal(sub[7], GL.UNSIGNED_BYTE);
  assert.deepEqual(Array.from(h.backing), [10, 20, 30, 40, 50, 60]);

  const alignIdx = gl.calls.findIndex((c) => c.method === 'pixelStorei' && c.args[0] === GL.UNPACK_ALIGNMENT && c.args[1] === 1);
  const subIdx = gl.calls.findIndex((c) => c.method === 'texSubImage2D');
  assert.ok(alignIdx !== -1 && alignIdx < subIdx, 'UNPACK_ALIGNMENT=1 set before texSubImage2D');
  assert.equal(tm.getStats().uploadBytes, 6);
  assert.equal(tm.getStats().totalTextureBytes, 6);
});

test('rgba32f defaults to NEAREST, uses RGBA32F internalFormat, FLOAT type, and 16 bytes per texel', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const data = new Float32Array(2 * 2 * 4).fill(0.25);
  const texId = tm.createTexture({ width: 2, height: 2, format: 'rgba32f', data });
  const h = tm.getTextureHandle(texId);

  assert.equal(h.storage.internalformat, GL.RGBA32F);
  assert.equal(h.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(h.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  const sub = gl.callsTo('texSubImage2D')[0].args;
  assert.equal(sub[6], GL.RGBA);
  assert.equal(sub[7], GL.FLOAT);
  assert.equal(sub[8], data);
  assert.equal(tm.getStats().uploadBytes, 64);
  assert.equal(tm.getStats().totalTextureBytes, 64);

  tm.updateSubTexture(texId, { x: 1, y: 1, width: 1, height: 1, data: new Float32Array([1, 2, 3, 4]) });
  assert.equal(tm.getStats().uploadBytes, 64 + 16);
});

test('createTexture from source uploads via texSubImage2D and unwraps wx-style __raw wrappers', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const raw = { native: true, width: 4, height: 2 };
  const texId = tm.createTexture({ width: 4, height: 2, source: { __raw: raw } });
  const sub = gl.callsTo('texSubImage2D')[0].args;
  assert.equal(sub.length, 7);
  assert.deepEqual(sub.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(sub[6], raw);
  assert.equal(tm.getStats().uploadBytes, 32);
  assert.equal(tm.getTextureHandle(texId).params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
});

test('bindTexture deduplicates repeated binds and tracks lastBindChanges plus boundTexId', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2 });
  const b = tm.createTexture({ width: 2, height: 2 });

  tm.resetFrameCounters();
  gl.resetCalls();
  assert.equal(tm.getStats().lastBindChanges, 0);

  assert.equal(tm.bindTexture(a), true);
  assert.equal(tm.bindTexture(a), false);
  assert.equal(tm.bindTexture(a), false);
  assert.equal(tm.bindTexture(b), true);
  assert.equal(tm.bindTexture(b), false);
  assert.equal(tm.bindTexture(a), true);

  assert.equal(gl.callsTo('bindTexture').length, 3);
  assert.equal(tm.getStats().lastBindChanges, 3);
  assert.equal(tm.getStats().boundTexId, a);
  assert.equal(tm.getStats().uploadBytes, 0, 'frame uploadBytes unaffected by binds');

  tm.resetFrameCounters();
  assert.equal(tm.getStats().lastBindChanges, 0);
  assert.equal(tm.getStats().uploadBytes, 0);
});

test('updateSubTexture uploads exact region bytes to (x, y) and accumulates stats and uploads', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4) });

  tm.resetFrameCounters();
  const patch = new Uint8Array([
    1, 2, 3, 4, 5, 6, 7, 8,
    9, 10, 11, 12, 13, 14, 15, 16,
  ]);
  const result = tm.updateSubTexture(texId, { x: 2, y: 3, width: 2, height: 2, data: patch });
  assert.equal(result, 16);

  const h = tm.getTextureHandle(texId);
  const lastUpload = h.subUploads[h.subUploads.length - 1];
  assert.deepEqual([lastUpload.x, lastUpload.y, lastUpload.width, lastUpload.height], [2, 3, 2, 2]);
  assert.equal(lastUpload.pixels, patch);

  const row0 = 3 * 32 + 2 * 4;
  const row1 = 4 * 32 + 2 * 4;
  assert.deepEqual(Array.from(h.backing.subarray(row0, row0 + 8)), Array.from(patch.subarray(0, 8)));
  assert.deepEqual(Array.from(h.backing.subarray(row1, row1 + 8)), Array.from(patch.subarray(8, 16)));
  assert.deepEqual(Array.from(h.backing.subarray(0, 16)), new Array(16).fill(0));

  assert.equal(tm.getStats().uploadBytes, 16);
  assert.equal(tm.getStats().uploads, 1);
  assert.equal(tm.getStats().totalTextureBytes, 256);

  tm.updateSubTexture(texId, { x: 0, y: 0, width: 4, height: 4, data: new Uint8Array(64) });
  assert.equal(tm.getStats().uploadBytes, 80);
  assert.equal(tm.getStats().uploads, 2);
});

test('partial update pins UNPACK_SKIP_PIXELS/ROWS, FLIP_Y, PREMULTIPLY_ALPHA and ALIGNMENT before texSubImage2D (wx real-device safety)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 32, height: 32, data: new Uint8Array(32 * 32 * 4).fill(1) });
  tm.resetFrameCounters();
  gl.resetCalls();

  tm.updateSubTexture(texId, { x: 5, y: 7, width: 4, height: 3, data: new Uint8Array(4 * 3 * 4).fill(9) });

  assert.equal(gl.nonzeroSkipEverSet, false);
  const skipCalls = gl.callsTo('pixelStorei')
    .filter((c) => c.args[0] === GL.UNPACK_SKIP_PIXELS || c.args[0] === GL.UNPACK_SKIP_ROWS);
  assert.equal(skipCalls.length, 2, 'both skip parameters explicitly pinned');
  assert.ok(skipCalls.every((c) => c.args[1] === 0), 'skip values pinned to 0');
  const last = gl.callsTo('texSubImage2D').at(-1).args;
  assert.equal(last.length, 9);
  assert.deepEqual(last.slice(2, 6), [5, 7, 4, 3]);
  const upload = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.deepEqual(upload.unpack, {
    alignment: 1,
    skipPixels: 0,
    skipRows: 0,
    flipY: false,
    premultiplyAlpha: false,
  });
});

test('updateSubTexture validates bounds, positive size, missing data, and unknown texId', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, format: 'r8' });

  assert.throws(() => tm.updateSubTexture(texId, { x: 2, y: 0, width: 3, height: 1, data: new Uint8Array(3) }), /exceeds/);
  assert.throws(() => tm.updateSubTexture(texId, { x: -1, y: 0, width: 1, height: 1, data: new Uint8Array(1) }), /x/);
  assert.throws(() => tm.updateSubTexture(texId, { x: 0, y: 0, width: 0, height: 1, data: new Uint8Array(1) }), /width/);
  assert.throws(() => tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(2) }), /byteLength/);
  assert.throws(() => tm.updateSubTexture(texId, { x: 0, y: 0, width: 1, height: 1 }), /data/);
  assert.throws(() => tm.updateSubTexture(999, { x: 0, y: 0, width: 1, height: 1, data: new Uint8Array(1) }), /unknown texture/);
});

test('refcount acquire/release keeps shared texture alive until final release deletes it', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ key: 'shared', width: 4, height: 4, data: new Uint8Array(64) });
  assert.equal(tm.getStats().textures, 1);
  assert.equal(tm.getTextureInfo(a).refCount, 1);

  assert.equal(tm.acquire(a), a);
  assert.equal(tm.getTextureInfo(a).refCount, 2);

  assert.equal(tm.release(a), false);
  assert.equal(tm.getStats().textures, 1);
  assert.equal(gl.callsTo('deleteTexture').length, 0);

  assert.equal(tm.release(a), true);
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(gl.callsTo('deleteTexture').length, 1);
  assert.equal(tm.release(a), false);
});

test('key dedup returns the same texId with bumped refcount and releases after matching refs', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const first = tm.createTexture({ key: 'icon:star', width: 2, height: 2, data: new Uint8Array(16) });
  const second = tm.createTexture({ key: 'icon:star', width: 2, height: 2, data: new Uint8Array(16) });

  assert.equal(first, second);
  assert.equal(tm.getStats().textures, 1);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.equal(tm.getTextureInfo(first).refCount, 2);

  tm.release('icon:star');
  assert.equal(tm.getStats().textures, 1);
  tm.release(first);
  assert.equal(tm.getStats().textures, 0);

  const third = tm.createTexture({ key: 'icon:star', width: 2, height: 2 });
  assert.notEqual(third, first);
});

test('releasing the currently bound texture clears boundTexId and allows clean rebinding', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const a = tm.createTexture({ width: 2, height: 2 });
  tm.bindTexture(a);
  assert.equal(tm.getStats().boundTexId, a);
  tm.release(a);
  assert.equal(tm.getStats().boundTexId, null);
  assert.equal(tm.getStats().textures, 0);

  const b = tm.createTexture({ width: 2, height: 2 });
  tm.bindTexture(b);
  assert.equal(tm.getStats().boundTexId, b);
});

test('maxTextureBytes budget rejects over-budget allocation without leaking GL texture or bytes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 100 });
  tm.createTexture({ width: 5, height: 5 }); // 100 bytes
  assert.throws(() => tm.createTexture({ width: 2, height: 2 }), /budget exceeded/);
  assert.equal(tm.getStats().textures, 1);
  assert.equal(tm.getStats().totalTextureBytes, 100);
  assert.equal(gl.callsTo('deleteTexture').length, 0, 'budget checked before gl.createTexture');
  assert.equal(gl.callsTo('createTexture').length, 1);
});

test('failed upload rolls back handle and leaves no phantom bytes or texture count', () => {
  const gl = createMockGL();
  const originalSub = gl.texSubImage2D;
  let shouldFail = false;
  gl.texSubImage2D = function (...args) {
    if (shouldFail) throw new Error('simulated GPU upload failure');
    return originalSub.apply(this, args);
  };
  const tm = createTextureManager({ gl });
  shouldFail = true;
  assert.throws(() => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }), /simulated GPU upload failure/);
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(tm.getStats().uploadBytes, 0);
  assert.equal(gl.textures[0].deleted, true);
});

test('r8 updateSubTexture uses UNPACK_ALIGNMENT=1 and counts exact partial bytes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  tm.resetFrameCounters();

  tm.updateSubTexture(texId, { x: 2, y: 3, width: 3, height: 2, data: new Uint8Array([1, 2, 3, 4, 5, 6]) });
  assert.equal(tm.getStats().uploadBytes, 6);
  assert.equal(tm.getStats().uploads, 1);
  assert.equal(tm.getStats().totalTextureBytes, 64, 'totalTextureBytes reflects allocated texture memory, not uploads');
  assert.equal(gl.callsTo('pixelStorei').at(-1).args[1], 1);

  const h = tm.getTextureHandle(texId);
  assert.deepEqual([h.backing[3 * 8 + 2], h.backing[3 * 8 + 3], h.backing[3 * 8 + 4]], [1, 2, 3]);
  assert.deepEqual([h.backing[4 * 8 + 2], h.backing[4 * 8 + 3], h.backing[4 * 8 + 4]], [4, 5, 6]);
});

test('invalid createTexture dimensions are rejected', () => {
  const tm = createTextureManager({ gl: createMockGL() });
  assert.throws(() => tm.createTexture({ width: 0, height: 2 }), /width/);
  assert.throws(() => tm.createTexture({ width: 2, height: 2.5 }), /height/);
  assert.throws(() => tm.createTexture({ width: -1, height: 2 }), /width/);
  assert.throws(() => createTextureManager({}), /gl/);
});
