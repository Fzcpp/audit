// M519: pinTableUnpackState skips no-op UNPACK pixelStorei writes.
//
// When the caller's unpack state already equals the tight-unpack tuple pinned
// for RGBA32F table uploads, a real upload must not issue any pixelStorei
// call at all. When foreign values are present they are pinned for the upload
// and restored to the caller's values afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureGradientTableGLTexture } from '../../src/air-render/batch.mjs';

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

// Exact pinned tuple from UNPACK_PIN_NAMES in src/air-render/batch.mjs.
const PINNED_UNPACK = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 0,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 0,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 0,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 4,
});

// Foreign (caller-dirty) unpack values to pin over and restore.
const FOREIGN_UNPACK = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 140,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 1,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 2,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 2,
});

function createMockGL(initialUnpack) {
  const counts = { pixelStorei: 0, texSubImage2D: 0, getParameter: 0 };
  const pixelStore = { ...initialUnpack };
  const bindings = new Map();
  let activeUnit = 0;
  let nextTextureId = 1;
  const uploads = [];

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
      activeUnit = unit - GL_ENUMS.TEXTURE0;
    },
    bindTexture(_target, texture) {
      bindings.set(activeUnit, texture);
    },
    createTexture() {
      return { id: nextTextureId++ };
    },
    deleteTexture(texture) {
      for (const [unit, bound] of bindings) {
        if (bound === texture) bindings.delete(unit);
      }
    },
    texStorage2D() {},
    texParameteri() {},
    texSubImage2D(_target, _level, _x, _y, width, height, _format, _type, data) {
      counts.texSubImage2D += 1;
      uploads.push({ width, height, data: Float32Array.from(data.subarray(0, width * height * 4)) });
    },
  };

  return { gl, counts, pixelStore, uploads };
}

test('already-pinned unpack state: real table upload issues zero pixelStorei calls', () => {
  const mock = createMockGL(PINNED_UNPACK);
  const state = {};
  const table = new Float32Array(16).fill(0.5);

  const result = ensureGradientTableGLTexture(mock.gl, table, state);

  assert.equal(result.uploaded, true, 'real upload happened');
  assert.ok(mock.counts.texSubImage2D >= 1, 'texSubImage2D called at least once');
  assert.equal(mock.counts.pixelStorei, 0, 'no pixelStorei when every UNPACK value is already pinned');
  assert.deepEqual({ ...mock.pixelStore }, { ...PINNED_UNPACK }, 'unpack state unchanged');
  assert.deepEqual(Array.from(mock.uploads[0].data), Array.from(table));
});

test('foreign unpack state: values pinned during upload and restored afterwards', () => {
  const mock = createMockGL(FOREIGN_UNPACK);
  const state = {};
  const table = new Float32Array(16).fill(0.25);
  const observed = [];
  const originalTexSubImage2D = mock.gl.texSubImage2D.bind(mock.gl);
  mock.gl.texSubImage2D = (...args) => {
    observed.push({ ...mock.pixelStore });
    return originalTexSubImage2D(...args);
  };

  const result = ensureGradientTableGLTexture(mock.gl, table, state);

  assert.equal(result.uploaded, true, 'real upload happened');
  assert.ok(mock.counts.texSubImage2D >= 1, 'texSubImage2D called at least once');
  assert.ok(mock.counts.pixelStorei > 0, 'foreign values were pinned');
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0], { ...PINNED_UNPACK }, 'unpack tuple pinned at upload time');
  assert.deepEqual({ ...mock.pixelStore }, { ...FOREIGN_UNPACK }, 'caller unpack state restored after upload');
});
