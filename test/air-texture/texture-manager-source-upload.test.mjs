import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { GL, createMockGL } from './helpers.mjs';

function lastSubUpload(gl) {
  const subs = gl.callsTo('texSubImage2D');
  assert.ok(subs.length > 0, 'a texSubImage2D upload was recorded');
  return subs.at(-1);
}

test('createTexture source upload honors flipY/premultiplyAlpha unpack pins and keeps 7-arg source overload', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const source = { width: 4, height: 3, native: true };
  const texId = tm.createTexture({ width: 4, height: 3, flipY: true, premultiplyAlpha: true, source });
  const call = lastSubUpload(gl);
  assert.equal(call.args.length, 7, 'full native source uses the 7-arg overload');
  assert.equal(call.args[6], source);
  const upload = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(upload.mode, 'source');
  assert.equal(upload.unpack.flipY, true);
  assert.equal(upload.unpack.premultiplyAlpha, true);
  assert.equal(upload.unpack.alignment, 1);
});

test('updateSubTexture full native source uses the 7-arg overload and the record flipY/premultiplyAlpha pins', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 6, height: 5, flipY: true, premultiplyAlpha: true });
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
  const source = { width: 6, height: 5, native: true };
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 6, height: 5, source });
  const call = lastSubUpload(gl);
  assert.equal(call.args.length, 7, 'full-region source re-upload uses 7-arg overload');
  assert.deepEqual(call.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(call.args[6], source);
  const upload = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(upload.mode, 'source');
  assert.equal(upload.unpack.flipY, true);
  assert.equal(upload.unpack.premultiplyAlpha, true);
  assert.equal(upload.unpack.skipPixels, 0);
  assert.equal(upload.unpack.skipRows, 0);
});

test('updateSubTexture partial native source keeps the 9-arg sub-rect overload and honors canonical pins', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 10, height: 8, flipY: true, premultiplyAlpha: false });
  const patch = { width: 4, height: 3, data: new Uint8ClampedArray(4 * 3 * 4), native: true };
  tm.updateSubTexture(texId, { x: 2, y: 5, width: 4, height: 3, source: patch });
  const call = lastSubUpload(gl);
  assert.equal(call.args.length, 9, 'sub-rect source upload uses 9-arg overload');
  assert.deepEqual(call.args.slice(0, 8), [GL.TEXTURE_2D, 0, 2, 5, 4, 3, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(call.args[8], patch);
  const upload = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(upload.mode, 'source');
  assert.equal(upload.unpack.flipY, true, 'record flipY applied to the sub-rect source upload');
  assert.equal(upload.unpack.premultiplyAlpha, false);
  assert.equal(upload.unpack.skipPixels, 0);
  assert.equal(upload.unpack.skipRows, 0);
  assert.equal(upload.unpack.alignment, 1);
});

test('updateSubTexture source with flipY:false pins unpack off even when the caller left dirty unpack state', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4 });
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
  tm.updateSubTexture(texId, { x: 1, y: 2, width: 2, height: 2, source: { width: 2, height: 2 } });
  const upload = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(upload.unpack.flipY, false);
  assert.equal(upload.unpack.premultiplyAlpha, false);
  assert.equal(upload.unpack.skipPixels, 0);
  assert.equal(upload.unpack.skipRows, 0);
  assert.equal(upload.unpack.alignment, 1);
});

test('updateSubTexture source failure keeps the record and does not poison the upload path', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4 });
  const handle = tm.getTextureHandle(texId);
  const original = gl.texSubImage2D;
  gl.texSubImage2D = (...args) => {
    if (args.length === 7 && args[6] && !ArrayBuffer.isView(args[6])) throw new Error('injected source failure');
    return original(...args);
  };
  try {
    assert.throws(
      () => tm.updateSubTexture(texId, { x: 0, y: 0, width: 4, height: 4, source: { width: 4, height: 4 } }),
      /injected source failure/,
    );
  } finally {
    gl.texSubImage2D = original;
  }
  assert.equal(tm.has(texId), true);
  assert.equal(tm.getTextureHandle(texId), handle);
  assert.equal(tm.getStats().textures, 1);
});
