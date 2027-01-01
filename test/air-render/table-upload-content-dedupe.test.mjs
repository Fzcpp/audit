// M495: table upload content dedupe.
//
// Raw Float32Array grad/clip tables carry no version and may arrive with a
// fresh array reference every frame. Both ensure*TableGLTexture helpers must
// compare the exact uploaded texel words against a private retained copy and
// skip the upload (plus borrowTableUnit / pinTableUnpackState / texSubImage2D)
// when the bytes are unchanged, while still uploading changed content and
// restoring the caller's unpack state.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureClipTableGLTexture,
  ensureGradientTableGLTexture,
} from '../../src/air-render/batch.mjs';
import {
  CLIP_TABLE_WIDTH,
  TEXTURE_UNIT_CLIP,
  TEXTURE_UNIT_GRAD,
} from '../../src/air-render/shaders.mjs';

const GL_ENUMS = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  MAX_TEXTURE_SIZE: 0x0d33,
  RGBA32F: 0x8814,
  RGBA: 0x1908,
  FLOAT: 0x1406,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

const DIRTY_UNPACK = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 140,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 1,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 2,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 8,
});

function createMockGL() {
  const counts = { getParameter: 0, pixelStorei: 0, texSubImage2D: 0, activeTexture: 0, bindTexture: 0 };
  const pixelStore = { ...DIRTY_UNPACK };
  const bindings = new Map();
  const deleted = new Set();
  const uploads = [];
  let activeUnit = 0;
  let nextTextureId = 1;
  let failNextTexSubImage2D = false;

  const gl = {
    ...GL_ENUMS,
    getParameter(pname) {
      counts.getParameter += 1;
      if (pname === GL_ENUMS.ACTIVE_TEXTURE) return GL_ENUMS.TEXTURE0 + activeUnit;
      if (pname === GL_ENUMS.TEXTURE_BINDING_2D) return bindings.get(activeUnit) || null;
      if (pname === GL_ENUMS.MAX_TEXTURE_SIZE) return 8192;
      if (pname in pixelStore) return pixelStore[pname];
      return 0;
    },
    pixelStorei(pname, value) {
      counts.pixelStorei += 1;
      pixelStore[pname] = value;
    },
    activeTexture(unit) {
      counts.activeTexture += 1;
      activeUnit = unit - GL_ENUMS.TEXTURE0;
    },
    bindTexture(_target, texture) {
      counts.bindTexture += 1;
      bindings.set(activeUnit, texture);
    },
    createTexture() {
      return { id: nextTextureId++ };
    },
    deleteTexture(texture) {
      deleted.add(texture);
      for (const [unit, bound] of bindings) {
        if (bound === texture) bindings.delete(unit);
      }
    },
    texStorage2D() {},
    texParameteri() {},
    texSubImage2D(_target, _level, _x, _y, width, height, _format, _type, data) {
      if (failNextTexSubImage2D) {
        failNextTexSubImage2D = false;
        throw new Error('injected texSubImage2D failure');
      }
      counts.texSubImage2D += 1;
      uploads.push({ width, height, data: Float32Array.from(data.subarray(0, width * height * 4)) });
    },
  };

  return {
    gl,
    counts,
    pixelStore,
    uploads,
    deleted,
    failNextTexSubImage2D() { failNextTexSubImage2D = true; },
  };
}

function snapshotCounts(counts) {
  return { ...counts };
}

function assertCountDeltas(mock, before, expected, label) {
  for (const key of Object.keys(expected)) {
    assert.equal(
      mock.counts[key] - before[key],
      expected[key],
      `${label}: ${key} delta should be ${expected[key]}`,
    );
  }
}

test('gradient table: identical content skips upload, changed content uploads and restores unpack state', () => {
  const mock = createMockGL();
  const state = {};
  const initial = new Float32Array([1, 0, 0, 1, 0, 0, 1, 1]);
  const first = ensureGradientTableGLTexture(mock.gl, initial, state);
  assert.equal(first.uploaded, true);
  assert.equal(mock.counts.texSubImage2D, 1);
  assert.ok(mock.counts.getParameter > 0, 'first upload queries GL state');
  assert.equal(mock.uploads.length, 1);
  assert.deepEqual(Array.from(mock.uploads[0].data), Array.from(initial));
  assert.ok(state.uploadedWordsCopy instanceof Uint32Array, 'private word copy retained');
  assert.notEqual(state.uploadedWordsCopy.buffer, initial.buffer, 'private copy owns its buffer');
  assert.deepEqual({ ...mock.pixelStore }, { ...DIRTY_UNPACK }, 'unpack state restored after first upload');

  // Fresh array reference with identical content (no version).
  const before = snapshotCounts(mock.counts);
  const second = ensureGradientTableGLTexture(mock.gl, new Float32Array(initial), state);
  assert.equal(second.uploaded, false);
  assert.equal(second.texture, first.texture);
  assertCountDeltas(mock, before, {
    getParameter: 0,
    pixelStorei: 0,
    texSubImage2D: 0,
    activeTexture: 0,
    bindTexture: 0,
  }, 'identical fresh array');

  // Same array mutated in place with identical values.
  const beforeInPlace = snapshotCounts(mock.counts);
  initial[3] = 1;
  const third = ensureGradientTableGLTexture(mock.gl, initial, state);
  assert.equal(third.uploaded, false);
  assertCountDeltas(mock, beforeInPlace, {
    getParameter: 0,
    pixelStorei: 0,
    texSubImage2D: 0,
    activeTexture: 0,
    bindTexture: 0,
  }, 'in-place same values');

  // Changed content in the middle must upload the new texels.
  const beforeChange = snapshotCounts(mock.counts);
  initial[4] = 0.25;
  const fourth = ensureGradientTableGLTexture(mock.gl, initial, state);
  assert.equal(fourth.uploaded, true);
  assertCountDeltas(mock, beforeChange, {
    texSubImage2D: 1,
    getParameter: 8,
    pixelStorei: 12,
  }, 'changed content');
  assert.equal(mock.counts.texSubImage2D, 2);
  assert.deepEqual(Array.from(mock.uploads[1].data), Array.from(initial));
  assert.deepEqual({ ...mock.pixelStore }, { ...DIRTY_UNPACK }, 'unpack state restored after changed upload');

  // NaN payloads compare bit-identically (equal bits skip, different bits upload).
  initial[5] = Number.NaN;
  ensureGradientTableGLTexture(mock.gl, initial, state);
  assert.equal(mock.counts.texSubImage2D, 3);
  const beforeNaN = snapshotCounts(mock.counts);
  const nanCopy = new Float32Array(initial);
  ensureGradientTableGLTexture(mock.gl, nanCopy, state);
  assertCountDeltas(mock, beforeNaN, { getParameter: 0, pixelStorei: 0, texSubImage2D: 0 }, 'identical NaN bits');
});

test('clip table: identical content skips upload, changed content uploads and restores unpack state', () => {
  const mock = createMockGL();
  const state = {};
  const wordCount = CLIP_TABLE_WIDTH * 4;
  const initial = new Float32Array(wordCount);
  for (let i = 0; i < wordCount; i += 1) initial[i] = i * 0.5;

  const first = ensureClipTableGLTexture(mock.gl, initial, state);
  assert.equal(first.uploaded, true);
  assert.equal(mock.counts.texSubImage2D, 1);
  assert.equal(mock.uploads[0].width, CLIP_TABLE_WIDTH);
  assert.equal(mock.uploads[0].height, 1);
  assert.ok(state.uploadedWordsCopy instanceof Uint32Array);
  assert.notEqual(state.uploadedWordsCopy.buffer, initial.buffer, 'private copy owns its buffer');
  assert.deepEqual({ ...mock.pixelStore }, { ...DIRTY_UNPACK });

  const before = snapshotCounts(mock.counts);
  const second = ensureClipTableGLTexture(mock.gl, new Float32Array(initial), state);
  assert.equal(second.uploaded, false);
  assert.equal(second.texture, first.texture);
  assertCountDeltas(mock, before, {
    getParameter: 0,
    pixelStorei: 0,
    texSubImage2D: 0,
    activeTexture: 0,
    bindTexture: 0,
  }, 'identical fresh clip array');

  const beforeInPlace = snapshotCounts(mock.counts);
  initial[100] = initial[100];
  const third = ensureClipTableGLTexture(mock.gl, initial, state);
  assert.equal(third.uploaded, false);
  assertCountDeltas(mock, beforeInPlace, {
    getParameter: 0,
    pixelStorei: 0,
    texSubImage2D: 0,
    activeTexture: 0,
    bindTexture: 0,
  }, 'in-place same clip values');

  const beforeChange = snapshotCounts(mock.counts);
  initial[200] = 42.5;
  const fourth = ensureClipTableGLTexture(mock.gl, initial, state);
  assert.equal(fourth.uploaded, true);
  assertCountDeltas(mock, beforeChange, {
    texSubImage2D: 1,
    getParameter: 8,
    pixelStorei: 12,
  }, 'changed clip content');
  assert.equal(mock.counts.texSubImage2D, 2);
  assert.deepEqual(Array.from(mock.uploads[1].data), Array.from(initial));
  assert.deepEqual({ ...mock.pixelStore }, { ...DIRTY_UNPACK }, 'unpack state restored after changed clip upload');
});

test('new-texture upload failure clears the private word copy so the next call retries', () => {
  const mock = createMockGL();
  const state = {};
  const table = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
  ensureGradientTableGLTexture(mock.gl, table, state);
  assert.ok(state.uploadedWordsCopy instanceof Uint32Array);

  // Force a new allocation (wider table) and fail the upload after reset.
  const wider = new Float32Array(16).fill(0.5);
  mock.failNextTexSubImage2D();
  assert.throws(() => ensureGradientTableGLTexture(mock.gl, wider, state), /injected texSubImage2D failure/);
  assert.equal(state.uploadedWordsCopy, null, 'private copy cleared on needNewTexture reset path');
  assert.equal(state.uploadedVersion, undefined);
  assert.equal(state.uploadedData, null);

  // Retry with the same wider data must upload now.
  const retry = ensureGradientTableGLTexture(mock.gl, wider, state);
  assert.equal(retry.uploaded, true);
  assert.equal(mock.counts.texSubImage2D, 2);
  assert.ok(state.uploadedWordsCopy instanceof Uint32Array);
  assert.equal(state.uploadedWordsCopy.length, 16);
});

test('table unit constants stay as expected for the borrowed units', () => {
  assert.equal(TEXTURE_UNIT_GRAD, 1);
  assert.equal(TEXTURE_UNIT_CLIP, 2);
});
