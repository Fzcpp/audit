import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SNAPSHOT_PARAMS,
  createGlStateGuard,
} from '../../src/air-platform/gl-state-guard.mjs';

const GL = Object.freeze({
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  ONE: 1,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FRAMEBUFFER: 0x8d40,
  VIEWPORT: 0x0ba2,
  SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23,
  DEPTH_WRITEMASK: 0x0b72,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  FRAMEBUFFER_BINDING: 0x8ca6,
});

function defaultParamValues() {
  return {
    [GL.VIEWPORT]: [0, 0, 300, 200],
    [GL.SCISSOR_TEST]: false,
    [GL.BLEND]: true,
    [GL.BLEND_SRC_RGB]: 11,
    [GL.BLEND_DST_RGB]: 12,
    [GL.BLEND_SRC_ALPHA]: 13,
    [GL.BLEND_DST_ALPHA]: 14,
    [GL.COLOR_WRITEMASK]: [true, true, true, true],
    [GL.DEPTH_WRITEMASK]: true,
    [GL.DEPTH_TEST]: true,
    [GL.CULL_FACE]: false,
    [GL.STENCIL_TEST]: false,
    [GL.FRAMEBUFFER_BINDING]: null,
  };
}

function createMockGl(overrides = {}) {
  const calls = [];
  const paramValues = defaultParamValues();
  return {
    ...GL,
    drawingBufferWidth: 320,
    drawingBufferHeight: 240,
    calls,
    viewport(w, h, width, height) {
      calls.push(['viewport', w, h, width, height]);
    },
    enable(cap) {
      calls.push(['enable', cap]);
    },
    disable(cap) {
      calls.push(['disable', cap]);
    },
    blendFuncSeparate(srcRgb, dstRgb, srcAlpha, dstAlpha) {
      calls.push(['blendFuncSeparate', srcRgb, dstRgb, srcAlpha, dstAlpha]);
    },
    colorMask(r, g, b, a) {
      calls.push(['colorMask', r, g, b, a]);
    },
    depthMask(flag) {
      calls.push(['depthMask', flag]);
    },
    bindFramebuffer(target, fb) {
      calls.push(['bindFramebuffer', target, fb]);
    },
    getParameter(param) {
      calls.push(['getParameter', param]);
      return paramValues[param];
    },
    ...overrides,
  };
}

test('default snapshot restores blend factors in one fixed-arity call and keeps reverse restore order', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, SNAPSHOT_PARAMS.length);
  assert.deepEqual(saved.map((entry) => entry.name), SNAPSHOT_PARAMS);
  gl.calls.length = 0;
  const returned = guard.afterUiPass(saved);
  assert.equal(returned, saved);
  assert.deepEqual(gl.calls, [
    ['bindFramebuffer', GL.FRAMEBUFFER, null],
    ['disable', GL.STENCIL_TEST],
    ['disable', GL.CULL_FACE],
    ['enable', GL.DEPTH_TEST],
    ['depthMask', true],
    ['colorMask', true, true, true, true],
    ['blendFuncSeparate', 11, 12, 13, 14],
    ['enable', GL.BLEND],
    ['disable', GL.SCISSOR_TEST],
    ['viewport', 0, 0, 300, 200],
  ]);
  assert.equal(guard.getStats().restoreErrors, 0);
  assert.equal(guard.isActive(), false);
});

test('a single blend snapshot key expands to all four factors and restores them once', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND_SRC_RGB'] });
  const saved = guard.beforeUiPass();
  assert.deepEqual(
    saved.map((entry) => entry.name),
    ['BLEND_SRC_RGB', 'BLEND_DST_RGB', 'BLEND_SRC_ALPHA', 'BLEND_DST_ALPHA'],
  );
  const getParams = gl.calls
    .filter((call) => call[0] === 'getParameter')
    .map((call) => call[1]);
  assert.deepEqual(getParams, [
    GL.BLEND_SRC_RGB,
    GL.BLEND_DST_RGB,
    GL.BLEND_SRC_ALPHA,
    GL.BLEND_DST_ALPHA,
  ]);
  gl.calls.length = 0;
  guard.afterUiPass(saved);
  assert.deepEqual(gl.calls, [['blendFuncSeparate', 11, 12, 13, 14]]);
});

test('blend factor collection keeps the last saved value per factor and forwards four arguments', () => {
  const gl = createMockGl({ getParameter() { return null; } });
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const snapshot = [
    { name: 'BLEND_SRC_RGB', param: GL.BLEND_SRC_RGB, value: 1 },
    { name: 'BLEND_DST_RGB', param: GL.BLEND_DST_RGB, value: 2 },
    { name: 'BLEND_SRC_ALPHA', param: GL.BLEND_SRC_ALPHA, value: 3 },
    { name: 'BLEND_DST_ALPHA', param: GL.BLEND_DST_ALPHA, value: 4 },
    { name: 'BLEND_SRC_RGB', param: GL.BLEND_SRC_RGB, value: 99 },
  ];
  gl.calls.length = 0;
  guard.afterUiPass(snapshot);
  assert.deepEqual(gl.calls, [['blendFuncSeparate', 99, 2, 3, 4]]);
});

test('missing blend factors report the first missing factor in declaration order', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const snapshot = [
    { name: 'BLEND_SRC_RGB', param: GL.BLEND_SRC_RGB, value: 7 },
    { name: 'BLEND_DST_ALPHA', param: GL.BLEND_DST_ALPHA, value: 9 },
  ];
  gl.calls.length = 0;
  assert.throws(
    () => guard.afterUiPass(snapshot),
    (err) => {
      assert.equal(err.name, 'GlStateRestoreError');
      assert.equal(err.code, 'GL_STATE_RESTORE_ERRORS');
      assert.equal(err.errors.length, 1);
      assert.equal(err.errors[0].name, 'BLEND_FACTORS');
      assert.equal(
        err.errors[0].error.message,
        'GL state guard cannot restore blend factor BLEND_DST_RGB: snapshot value missing',
      );
      return true;
    },
  );
  assert.deepEqual(gl.calls, []);
  assert.equal(guard.getStats().restoreErrors, 1);
});

test('unavailable blendFuncSeparate is reported as an aggregate BLEND_FACTORS TypeError', () => {
  const gl = createMockGl({ blendFuncSeparate: undefined });
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const snapshot = [
    { name: 'BLEND_SRC_RGB', param: GL.BLEND_SRC_RGB, value: 1 },
    { name: 'BLEND_DST_RGB', param: GL.BLEND_DST_RGB, value: 2 },
    { name: 'BLEND_SRC_ALPHA', param: GL.BLEND_SRC_ALPHA, value: 3 },
    { name: 'BLEND_DST_ALPHA', param: GL.BLEND_DST_ALPHA, value: 4 },
  ];
  assert.throws(
    () => guard.afterUiPass(snapshot),
    (err) => {
      assert.equal(err.name, 'GlStateRestoreError');
      assert.equal(err.errors.length, 1);
      assert.equal(err.errors[0].name, 'BLEND_FACTORS');
      assert.ok(err.errors[0].error instanceof TypeError);
      assert.equal(
        err.errors[0].error.message,
        'GL state guard cannot restore blend factors: blendFuncSeparate unavailable',
      );
      return true;
    },
  );
});

test('a throwing snapshot index is isolated and remaining entries still restore', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const snapshot = [{ name: 'DEPTH_TEST', param: GL.DEPTH_TEST, value: false }];
  const boom = new Error('index read boom');
  Object.defineProperty(snapshot, 1, {
    get() {
      throw boom;
    },
    enumerable: true,
    configurable: true,
  });
  assert.equal(snapshot.length, 2);
  gl.calls.length = 0;
  assert.throws(
    () => guard.afterUiPass(snapshot),
    (err) => {
      assert.equal(err.name, 'GlStateRestoreError');
      assert.equal(err.errors.length, 1);
      assert.equal(err.errors[0].name, 'SNAPSHOT_ENTRY');
      assert.equal(err.errors[0].param, null);
      assert.equal(err.errors[0].error, boom);
      return true;
    },
  );
  assert.deepEqual(gl.calls, [['disable', GL.DEPTH_TEST]]);
});

test('a throwing blend value getter is isolated and does not invoke blendFuncSeparate', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  const valueBoom = new Error('value read boom');
  const snapshot = [
    { name: 'VIEWPORT', param: GL.VIEWPORT, value: [0, 0, 64, 32] },
    {
      name: 'BLEND_SRC_RGB',
      param: GL.BLEND_SRC_RGB,
      get value() {
        throw valueBoom;
      },
    },
  ];
  gl.calls.length = 0;
  assert.throws(
    () => guard.afterUiPass(snapshot),
    (err) => {
      assert.equal(err.name, 'GlStateRestoreError');
      assert.equal(err.errors.length, 1);
      assert.equal(err.errors[0].name, 'SNAPSHOT_ENTRY');
      assert.equal(err.errors[0].error, valueBoom);
      return true;
    },
  );
  assert.deepEqual(gl.calls, [['viewport', 0, 0, 64, 32]]);
});

test('snapshots without blend factors never call blendFuncSeparate', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['DEPTH_TEST', 'DEPTH_WRITEMASK'] });
  const saved = guard.beforeUiPass();
  gl.calls.length = 0;
  guard.afterUiPass(saved);
  assert.deepEqual(gl.calls, [
    ['depthMask', true],
    ['enable', GL.DEPTH_TEST],
  ]);
});
