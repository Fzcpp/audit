// M701: pinTableUnpackState saves unpack state as a flat pair list
// [pname0, val0, pname1, val1, ...] (no per-param tuple allocation) and
// restoreTableUnpackState restores from the same flat layout.
//
// Both functions are module-internal; this test drives them through the real
// table upload entry point and asserts the restore sequence is identical to
// the previous tuple-based reference implementation.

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

// Exact order + pinned values of UNPACK_PIN_NAMES in src/air-render/batch.mjs.
const PIN_TUPLE = Object.freeze([
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL, false],
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  [GL_ENUMS.UNPACK_ROW_LENGTH, 0],
  [GL_ENUMS.UNPACK_SKIP_ROWS, 0],
  [GL_ENUMS.UNPACK_SKIP_PIXELS, 0],
  [GL_ENUMS.UNPACK_ALIGNMENT, 4],
]);

const FOREIGN_UNPACK = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 140,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 1,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 2,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 2,
});

const PINNED_UNPACK = Object.freeze(Object.fromEntries(PIN_TUPLE));

// Mixed caller state: every other param already equals the pinned value.
const MIXED_UNPACK = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 0,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 3,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 0,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 8,
});

function createMockGL(initialUnpack) {
  const pixelStore = { ...initialUnpack };
  const pixelStoreLog = [];
  const getParameterLog = [];
  const bindings = new Map();
  let activeUnit = 0;
  let nextTextureId = 1;

  const gl = {
    ...GL_ENUMS,
    getParameter(pname) {
      getParameterLog.push(pname);
      if (pname === GL_ENUMS.ACTIVE_TEXTURE) return GL_ENUMS.TEXTURE0 + activeUnit;
      if (pname === GL_ENUMS.TEXTURE_BINDING_2D) return bindings.get(activeUnit) || null;
      if (pname === GL_ENUMS.MAX_TEXTURE_SIZE) return 8192;
      if (pname in pixelStore) return pixelStore[pname];
      return 0;
    },
    pixelStorei(pname, value) {
      pixelStoreLog.push([pname, value]);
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
    texSubImage2D() {},
  };

  return { gl, pixelStore, pixelStoreLog, getParameterLog };
}

// Reference: the pre-M701 tuple implementation of pin/restore, reproduced
// verbatim in the test so both representations are compared on identical gl.
function referencePinRestore(initialUnpack) {
  const pixelStore = { ...initialUnpack };
  const log = [];
  const saved = [];
  const glRef = {
    getParameter(pname) {
      return pname in pixelStore ? pixelStore[pname] : 0;
    },
    pixelStorei(pname, value) {
      log.push([pname, value]);
      pixelStore[pname] = value;
    },
  };
  for (let i = 0; i < PIN_TUPLE.length; i += 1) {
    const [pname, pinned] = PIN_TUPLE[i];
    let alreadyPinned = false;
    const prev = glRef.getParameter(pname);
    if (prev === pinned) alreadyPinned = true;
    else if (typeof prev === 'boolean' || (typeof prev === 'number' && Number.isFinite(prev))) saved.push([pname, prev]);
    if (alreadyPinned) continue;
    glRef.pixelStorei(pname, pinned);
  }
  for (let i = 0; i < saved.length; i += 1) {
    glRef.pixelStorei(saved[i][0], saved[i][1]);
  }
  return { pixelStore, log };
}

function restoreLogFor(initialUnpack) {
  const mock = createMockGL(initialUnpack);
  const table = new Float32Array(16).fill(0.25);
  const result = ensureGradientTableGLTexture(mock.gl, table, {});
  assert.equal(result.uploaded, true, 'real upload happened');
  return mock;
}

test('restore pixelStorei sequence is identical to the tuple reference for foreign state', () => {
  const mock = restoreLogFor(FOREIGN_UNPACK);
  const ref = referencePinRestore(FOREIGN_UNPACK);

  assert.deepEqual(mock.pixelStoreLog, ref.log, 'pin + restore pixelStorei sequence matches tuple reference');
  assert.deepEqual({ ...mock.pixelStore }, { ...FOREIGN_UNPACK }, 'caller unpack state restored exactly');

  // Pin phase first, restore phase second; each foreign param written twice.
  const pinPhase = mock.pixelStoreLog.slice(0, PIN_TUPLE.length);
  const restorePhase = mock.pixelStoreLog.slice(PIN_TUPLE.length);
  assert.deepEqual(pinPhase, PIN_TUPLE.map(([p, v]) => [p, v]), 'all six params pinned in order');
  assert.deepEqual(
    restorePhase,
    PIN_TUPLE.map(([p]) => [p, FOREIGN_UNPACK[p]]),
    'all six params restored in order with their original values',
  );
});

test('mixed state: already-pinned params receive no pixelStorei, only foreign ones are saved/restored', () => {
  const mock = restoreLogFor(MIXED_UNPACK);
  const ref = referencePinRestore(MIXED_UNPACK);

  assert.deepEqual(mock.pixelStoreLog, ref.log, 'pin + restore pixelStorei sequence matches tuple reference');
  assert.deepEqual({ ...mock.pixelStore }, { ...MIXED_UNPACK }, 'caller unpack state restored exactly');

  const foreignParams = [
    [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true, false],
    [GL_ENUMS.UNPACK_SKIP_ROWS, 3, 0],
    [GL_ENUMS.UNPACK_ALIGNMENT, 8, 4],
  ];
  assert.deepEqual(
    mock.pixelStoreLog,
    [
      ...foreignParams.map(([p, _prev, pinned]) => [p, pinned]),
      ...foreignParams.map(([p, prev]) => [p, prev]),
    ],
    'only the three foreign params are pinned then restored',
  );
  const touched = new Set(mock.pixelStoreLog.map(([p]) => p));
  assert.equal(touched.has(GL_ENUMS.UNPACK_FLIP_Y_WEBGL), false, 'already-pinned FLIP_Y untouched');
  assert.equal(touched.has(GL_ENUMS.UNPACK_ROW_LENGTH), false, 'already-pinned ROW_LENGTH untouched');
  assert.equal(touched.has(GL_ENUMS.UNPACK_SKIP_PIXELS), false, 'already-pinned SKIP_PIXELS untouched');
});

test('fully pinned state: empty saved list issues zero pixelStorei calls', () => {
  const mock = restoreLogFor(PINNED_UNPACK);

  assert.deepEqual(mock.pixelStoreLog, [], 'no pixelStorei for pin or restore when nothing changed');
  assert.deepEqual({ ...mock.pixelStore }, { ...PINNED_UNPACK }, 'unpack state unchanged');
  assert.deepEqual(mock.getParameterLog.filter((p) => p in PINNED_UNPACK), PIN_TUPLE.map(([p]) => p), 'all six params still queried once each in order');
});
