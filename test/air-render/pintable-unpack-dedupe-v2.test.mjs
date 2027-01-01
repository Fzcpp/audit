// M780: pinTableUnpackState / borrowTableUnit scratch-pool contract.
//
// - Per upload the borrow path queries ACTIVE_TEXTURE once (drives both the
//   switch decision and the restore) and TEXTURE_BINDING_2D once; the six
//   UNPACK params are queried once each in UNPACK_PIN_NAMES order.
// - The saved unpack pairs and the borrowed-unit record come from
//   depth-indexed scratch pools, so a nested upload triggered from a host
//   hook inside texSubImage2D claims the next slot without clobbering the
//   outer call, and both restore exactly.
// - A throwing texSubImage2D still restores unpack state, the borrowed
//   unit's foreign binding and ACTIVE_TEXTURE, and releases its pool slot so
//   the next upload behaves identically.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureGradientTableGLTexture,
} from '../../src/air-render/batch.mjs';
import { TEXTURE_UNIT_GRAD } from '../../src/air-render/shaders.mjs';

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

const PINNED_UNPACK = Object.freeze(Object.fromEntries(PIN_TUPLE));

const FOREIGN_A = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 140,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 1,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 2,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 8,
});

const FOREIGN_B = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 64,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 4,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 1,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 2,
});

const T_ICON = Object.freeze({ __mockGlObject: true, label: 'T_ICON' });
const T_MAIN = Object.freeze({ __mockGlObject: true, label: 'T_MAIN' });

function createMockGL(initialUnpack, { activeUnit = 0, bindings = {} } = {}) {
  const counts = {
    getParameter: 0,
    pixelStorei: 0,
    texSubImage2D: 0,
    activeTexture: 0,
    bindTexture: 0,
    activeTextureQueries: 0,
    bindingQueries: 0,
  };
  const pixelStore = { ...initialUnpack };
  const getParameterLog = [];
  const pixelStoreLog = [];
  const units = new Map();
  for (const [unit, texture] of Object.entries(bindings)) units.set(Number(unit), texture);
  let active = activeUnit;
  let nextTextureId = 1;
  let hook = null;

  const gl = {
    ...GL_ENUMS,
    getParameter(pname) {
      counts.getParameter += 1;
      getParameterLog.push(pname);
      if (pname === GL_ENUMS.ACTIVE_TEXTURE) {
        counts.activeTextureQueries += 1;
        return GL_ENUMS.TEXTURE0 + active;
      }
      if (pname === GL_ENUMS.TEXTURE_BINDING_2D) {
        counts.bindingQueries += 1;
        return units.get(active) || null;
      }
      if (pname === GL_ENUMS.MAX_TEXTURE_SIZE) return 8192;
      if (pname in pixelStore) return pixelStore[pname];
      return 0;
    },
    pixelStorei(pname, value) {
      counts.pixelStorei += 1;
      pixelStoreLog.push([pname, value]);
      pixelStore[pname] = value;
    },
    activeTexture(unit) {
      counts.activeTexture += 1;
      active = unit - GL_ENUMS.TEXTURE0;
    },
    bindTexture(_target, texture) {
      counts.bindTexture += 1;
      units.set(active, texture);
    },
    createTexture() {
      return { id: nextTextureId++ };
    },
    deleteTexture(texture) {
      for (const [unit, bound] of units) {
        if (bound === texture) units.delete(unit);
      }
    },
    texStorage2D() {},
    texParameteri() {},
    texSubImage2D() {
      counts.texSubImage2D += 1;
      if (hook) hook();
    },
  };

  return {
    gl,
    counts,
    pixelStore,
    pixelStoreLog,
    getParameterLog,
    units,
    activeUnit: () => active,
    setHook(fn) { hook = fn; },
  };
}

// Pin + restore pixelStorei sequence for a given caller unpack state.
function expectedPinRestoreLog(unpack) {
  const log = [];
  for (const [pname, pinned] of PIN_TUPLE) {
    if (unpack[pname] === pinned) continue;
    log.push([pname, pinned]);
  }
  for (const [pname, pinned] of PIN_TUPLE) {
    if (unpack[pname] === pinned) continue;
    log.push([pname, unpack[pname]]);
  }
  return log;
}

const UNPACK_QUERY_ORDER = PIN_TUPLE.map(([pname]) => pname);

test('per-upload borrow queries ACTIVE_TEXTURE once, TEXTURE_BINDING_2D once, and the six UNPACK params once each in order', () => {
  const mock = createMockGL(FOREIGN_A, { activeUnit: 0, bindings: { 0: T_MAIN, [TEXTURE_UNIT_GRAD]: T_ICON } });
  const state = {};
  const table = new Float32Array([1, 0, 0, 1, 0, 0, 1, 1]);

  const result = ensureGradientTableGLTexture(mock.gl, table, state);

  assert.equal(result.uploaded, true, 'real upload happened');
  assert.equal(mock.counts.getParameter, 8, 'six UNPACK queries + ACTIVE_TEXTURE + TEXTURE_BINDING_2D');
  assert.equal(mock.counts.activeTextureQueries, 1, 'ACTIVE_TEXTURE queried exactly once per upload');
  assert.equal(mock.counts.bindingQueries, 1, 'TEXTURE_BINDING_2D queried exactly once per upload');
  assert.deepEqual(mock.getParameterLog, [GL_ENUMS.ACTIVE_TEXTURE, GL_ENUMS.TEXTURE_BINDING_2D, ...UNPACK_QUERY_ORDER]);
  assert.deepEqual(mock.pixelStoreLog, expectedPinRestoreLog(FOREIGN_A), 'pin then restore sequence');
  assert.deepEqual({ ...mock.pixelStore }, { ...FOREIGN_A }, 'caller unpack state restored');
  assert.equal(mock.activeUnit(), 0, 'ACTIVE_TEXTURE restored to prior unit');
  assert.equal(mock.units.get(0), T_MAIN, 'unit 0 untouched');
  assert.equal(mock.units.get(TEXTURE_UNIT_GRAD), T_ICON, 'foreign grad-unit binding restored');
});

test('already-pinned unpack and active unit already on the table unit: zero pixelStorei, no activeTexture switch, still minimal queries', () => {
  const mock = createMockGL(PINNED_UNPACK, { activeUnit: TEXTURE_UNIT_GRAD });
  const state = {};
  const table = new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]);

  const result = ensureGradientTableGLTexture(mock.gl, table, state);

  assert.equal(result.uploaded, true);
  assert.equal(mock.counts.pixelStorei, 0, 'no pixelStorei when every UNPACK value is already pinned');
  assert.equal(mock.counts.activeTexture, 0, 'no activeTexture call when the unit is already active');
  assert.equal(mock.counts.getParameter, 8);
  assert.equal(mock.counts.activeTextureQueries, 1);
  assert.equal(mock.counts.bindingQueries, 1);
  assert.equal(mock.activeUnit(), TEXTURE_UNIT_GRAD, 'active unit unchanged');
  assert.equal(mock.units.get(TEXTURE_UNIT_GRAD), result.texture, 'table texture left on the borrowed unit');
  assert.deepEqual({ ...mock.pixelStore }, { ...PINNED_UNPACK });
});

test('nested upload triggered from a texSubImage2D hook claims its own scratch slot and both calls restore independently', () => {
  const outer = createMockGL(FOREIGN_A, { activeUnit: 0, bindings: { 0: T_MAIN, [TEXTURE_UNIT_GRAD]: T_ICON } });
  const inner = createMockGL(FOREIGN_B, { activeUnit: 0, bindings: { [TEXTURE_UNIT_GRAD]: T_ICON } });
  const innerState = {};
  const innerTable = new Float32Array([0.25, 0.25, 0.25, 1, 0.5, 0.5, 0.5, 1]);
  let innerResult = null;
  let nested = false;

  outer.setHook(() => {
    if (nested) return;
    nested = true;
    innerResult = ensureGradientTableGLTexture(inner.gl, innerTable, innerState);
  });

  const outerState = {};
  const outerTable = new Float32Array([1, 0, 0, 1, 0, 0, 1, 1]);
  const outerResult = ensureGradientTableGLTexture(outer.gl, outerTable, outerState);

  assert.equal(nested, true, 'hook ran during the outer upload');
  assert.equal(outerResult.uploaded, true);
  assert.equal(innerResult.uploaded, true);
  assert.deepEqual({ ...outer.pixelStore }, { ...FOREIGN_A }, 'outer caller unpack restored after nested upload');
  assert.deepEqual({ ...inner.pixelStore }, { ...FOREIGN_B }, 'inner caller unpack restored');
  assert.deepEqual(outer.pixelStoreLog, expectedPinRestoreLog(FOREIGN_A), 'outer pin/restore sequence intact');
  assert.deepEqual(inner.pixelStoreLog, expectedPinRestoreLog(FOREIGN_B), 'inner pin/restore sequence intact');
  assert.equal(outer.activeUnit(), 0, 'outer active unit restored');
  assert.equal(outer.units.get(TEXTURE_UNIT_GRAD), T_ICON, 'outer foreign grad binding restored');
  assert.equal(inner.activeUnit(), 0, 'inner active unit restored');
  assert.equal(inner.units.get(TEXTURE_UNIT_GRAD), T_ICON, 'inner foreign grad binding restored');
});

test('throwing texSubImage2D restores unpack state, foreign binding and active unit; the next upload reuses the released slot', () => {
  const mock = createMockGL(FOREIGN_A, { activeUnit: 0, bindings: { 0: T_MAIN, [TEXTURE_UNIT_GRAD]: T_ICON } });
  const state = {};
  const table = new Float32Array([1, 0, 0, 1, 0, 0, 1, 1]);
  let fail = true;
  mock.setHook(() => {
    if (fail) {
      fail = false;
      throw new Error('injected texSubImage2D failure');
    }
  });

  assert.throws(() => ensureGradientTableGLTexture(mock.gl, table, state), /injected texSubImage2D failure/);
  assert.deepEqual({ ...mock.pixelStore }, { ...FOREIGN_A }, 'unpack state restored after throw');
  assert.equal(mock.activeUnit(), 0, 'active unit restored after throw');
  assert.equal(mock.units.get(TEXTURE_UNIT_GRAD), T_ICON, 'foreign binding restored after throw');

  const beforeRetry = { ...mock.counts };
  const logBeforeRetry = mock.pixelStoreLog.length;
  const retry = ensureGradientTableGLTexture(mock.gl, table, state);

  assert.equal(retry.uploaded, true, 'retry uploads the table');
  assert.deepEqual({ ...mock.pixelStore }, { ...FOREIGN_A }, 'unpack state restored after retry');
  assert.equal(mock.activeUnit(), 0, 'active unit restored after retry');
  assert.equal(mock.units.get(TEXTURE_UNIT_GRAD), T_ICON, 'foreign binding restored after retry');
  assert.equal(mock.counts.getParameter - beforeRetry.getParameter, 8, 'retry uses the same minimal query budget');
  assert.equal(mock.counts.activeTextureQueries - beforeRetry.activeTextureQueries, 1);
  assert.equal(mock.counts.bindingQueries - beforeRetry.bindingQueries, 1);
  assert.deepEqual(mock.pixelStoreLog.slice(logBeforeRetry), expectedPinRestoreLog(FOREIGN_A), 'retry pin/restore sequence');
});

test('repeated changed-content uploads reuse scratch slots with no state leakage across calls', () => {
  const mock = createMockGL(FOREIGN_A, { activeUnit: 0, bindings: { 0: T_MAIN, [TEXTURE_UNIT_GRAD]: T_ICON } });
  const state = {};
  const table = new Float32Array([1, 0, 0, 1, 0, 0, 1, 1]);

  for (let i = 0; i < 4; i += 1) {
    table[0] = 1 - i * 0.25;
    const before = { ...mock.counts };
    const logBefore = mock.pixelStoreLog.length;
    const result = ensureGradientTableGLTexture(mock.gl, table, state);
    assert.equal(result.uploaded, true, `upload ${i} uploaded changed content`);
    assert.equal(mock.counts.getParameter - before.getParameter, 8, `upload ${i} query budget stable`);
    assert.equal(mock.counts.activeTextureQueries - before.activeTextureQueries, 1);
    assert.equal(mock.counts.bindingQueries - before.bindingQueries, 1);
    assert.deepEqual(mock.pixelStoreLog.slice(logBefore), expectedPinRestoreLog(FOREIGN_A), `upload ${i} pin/restore sequence`);
    assert.deepEqual({ ...mock.pixelStore }, { ...FOREIGN_A }, `upload ${i} caller unpack restored`);
    assert.equal(mock.activeUnit(), 0, `upload ${i} active unit restored`);
    assert.equal(mock.units.get(TEXTURE_UNIT_GRAD), T_ICON, `upload ${i} foreign binding restored`);
  }
});
