import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createGlStateGuard, SNAPSHOT_PARAMS } from '../../src/air-platform/gl-state-guard.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-platform/gl-state-guard.mjs', import.meta.url);

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw, but it returned normally (fallback swallowed failure)');
}

test('source pure LF and zero node: imports; public API arity and default snapshot/restore behavior match contract', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must use pure LF');
  assert.equal(/^\s*import\s+.*from\s+['"]node:/m.test(source), false, 'zero node: imports in src');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

  assert.equal(createGlStateGuard.length, 0);
  assert.deepEqual(SNAPSHOT_PARAMS, [
    'VIEWPORT', 'SCISSOR_TEST', 'BLEND', 'BLEND_SRC_RGB', 'BLEND_DST_RGB', 'BLEND_SRC_ALPHA',
    'BLEND_DST_ALPHA', 'COLOR_WRITEMASK', 'DEPTH_WRITEMASK', 'DEPTH_TEST', 'CULL_FACE',
    'STENCIL_TEST', 'FRAMEBUFFER_BINDING',
  ]);
  assert.equal(Object.isFrozen(SNAPSHOT_PARAMS), true);

  const gl = createMockGl();
  const fbo = gl.getParameter(C.FRAMEBUFFER_BINDING);
  gl.viewport(3, 4, 500, 600);
  gl.enable(C.BLEND);
  gl.blendFuncSeparate(7, 8, 9, 10);
  gl.depthMask(true);
  gl.colorMask(false, true, false, true);
  gl.calls.length = 0;

  const guard = createGlStateGuard({ gl });
  assert.deepEqual(Object.keys(guard).sort(), ['afterUiPass', 'beforeUiPass', 'getStats', 'gl', 'isActive', 'resetStats', 'runUiPass']);
  assert.equal(guard.beforeUiPass.length, 0);
  assert.equal(guard.afterUiPass.length, 1);
  assert.equal(guard.runUiPass.length, 1);
  assert.equal(guard.getStats.length, 0);
  assert.equal(guard.resetStats.length, 0);

  const saved = guard.beforeUiPass();
  assert.equal(Object.isFrozen(saved), true, 'snapshot list is frozen');
  assert.equal(guard.isActive(), true);
  assert.deepEqual(gl.calls.slice(-9), [
    ['viewport', 0, 0, 1280, 720],
    ['disable', C.DEPTH_TEST],
    ['disable', C.CULL_FACE],
    ['disable', C.STENCIL_TEST],
    ['enable', C.BLEND],
    ['blendFuncSeparate', 1, C.ONE_MINUS_SRC_ALPHA, 1, C.ONE_MINUS_SRC_ALPHA],
    ['colorMask', true, true, true, true],
    ['depthMask', false],
    ['bindFramebuffer', C.FRAMEBUFFER, null],
  ]);

  guard.afterUiPass(saved);
  assert.equal(guard.isActive(), false);
  assert.equal(gl.getParameter(C.VIEWPORT).join(','), '3,4,500,600');
  assert.equal(gl.getParameter(C.BLEND), true);
  assert.equal(gl.getParameter(C.DEPTH_TEST), true);
  assert.equal(gl.getParameter(C.CULL_FACE), true);
  assert.equal(gl.getParameter(C.STENCIL_TEST), false);
  assert.equal(gl.getParameter(C.DEPTH_WRITEMASK), true);
  assert.deepEqual(gl.getParameter(C.COLOR_WRITEMASK), [false, true, false, true]);
  assert.deepEqual([
    gl.getParameter(C.BLEND_SRC_RGB), gl.getParameter(C.BLEND_DST_RGB),
    gl.getParameter(C.BLEND_SRC_ALPHA), gl.getParameter(C.BLEND_DST_ALPHA),
  ], [7, 8, 9, 10]);
  assert.equal(gl.getParameter(C.FRAMEBUFFER_BINDING), fbo);
});

test('mutation negative: throwing gl.getParameter throws typed error with cause and never runs partial-snapshot or UI-apply fallback', () => {
  const gl = createMockGl();
  const boom = new Error('host getParameter exploded');
  const queried = [];
  gl.getParameter = (param) => {
    queried.push(param);
    if (param === C.BLEND) throw boom;
    return true;
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST'] });
  const beforeCalls = gl.calls.length;
  const err = captureError(() => guard.beforeUiPass());
  assert.equal(err.code, 'GL_STATE_SNAPSHOT_CAPTURE_FAILED');
  assert.equal(err.cause, boom);
  assert.equal(err.param, C.BLEND);
  assert.equal(err.paramName, 'BLEND');
  assert.deepEqual(queried, [C.BLEND], 'must stop at first failed read instead of skipping to remaining params');
  assert.equal(gl.calls.length, beforeCalls, 'UI apply and partial restore must NEVER be invoked after capture failure');
  assert.equal(guard.isActive(), false);
  assert.equal(guard.getStats().snapshotCaptures, 0);
  assert.equal(guard.getStats().snapshotErrors, 1);
});

test('mutation negative: missing gl.getParameter throws coded TypeError and never skips capture to apply UI state', () => {
  const gl = createMockGl({ getParameter: undefined });
  delete gl.getParameter;
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  const beforeCalls = gl.calls.length;
  const err = captureError(() => guard.beforeUiPass());
  assert.ok(err instanceof TypeError);
  assert.equal(err.code, 'GL_STATE_GET_PARAMETER_UNAVAILABLE');
  assert.equal(gl.calls.length, beforeCalls, 'applyUiState fallback must NEVER be invoked when getParameter is missing');
  assert.equal(guard.isActive(), false);
});

test('mutation negative: throwing gl constant getter and throwing options.width getter never fall back to built-in table or drawingBuffer', () => {
  const gl1 = createMockGl();
  const constBoom = new Error('DEPTH_TEST getter exploded');
  Object.defineProperty(gl1, 'DEPTH_TEST', {
    configurable: true,
    get() {
      throw constBoom;
    },
  });
  const guard1 = createGlStateGuard({ gl: gl1, snapshotKeys: [] });
  assert.equal(captureError(() => guard1.beforeUiPass()), constBoom, 'original error must propagate without swallow');
  assert.equal(gl1.calls.some((c) => c[0] === 'disable' && c[1] === C.DEPTH_TEST), false, 'built-in constant fallback never invoked');
  assert.equal(gl1.calls.some((c) => c[0] === 'enable' && c[1] === C.BLEND), false, 'applyUiState stops at the throwing constant read instead of continuing');

  const gl2 = createMockGl({ drawingBufferWidth: 512, drawingBufferHeight: 256 });
  const widthBoom = new Error('options.width getter exploded');
  const options = { gl: gl2, snapshotKeys: [] };
  Object.defineProperty(options, 'width', {
    enumerable: true,
    get() {
      throw widthBoom;
    },
  });
  const guard2 = createGlStateGuard(options);
  assert.equal(captureError(() => guard2.beforeUiPass()), widthBoom);
  assert.equal(gl2.calls.some((c) => c[0] === 'viewport'), false, 'drawingBuffer width fallback never invoked');
});

test('mutation negative: applyUiState failure never swallows restore failure and never leaks stack state', () => {
  const gl = createMockGl();
  const applyBoom = new Error('viewport host failure');
  const restoreBoom = new Error('disable restore failure');
  gl.viewport = () => {
    throw applyBoom;
  };
  const originalEnable = gl.enable.bind(gl);
  gl.enable = (cap) => {
    if (cap === C.DEPTH_TEST) throw restoreBoom;
    return originalEnable(cap);
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: ['DEPTH_TEST'] });
  const err = captureError(() => guard.beforeUiPass());
  assert.equal(err.code, 'GL_STATE_APPLY_AND_RESTORE_FAILED');
  assert.equal(err.cause, applyBoom, 'cause must be the original apply error');
  assert.equal(err.restoreError.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(err.restoreError.cause, restoreBoom, 'restore aggregate cause is first restore failure');
  assert.equal(guard.isActive(), false, 'failed pass must not stay on the active stack');
  assert.equal(guard.getStats().activeDepth, 0);

  const gl2 = createMockGl();
  gl2.viewport = () => {
    throw applyBoom;
  };
  const guard2 = createGlStateGuard({ gl: gl2, snapshotKeys: ['BLEND'] });
  assert.equal(captureError(() => guard2.beforeUiPass()), applyBoom);
  assert.equal(gl2.getParameter(C.BLEND), false, 'pre-pass state restored when restore succeeds');
  assert.equal(guard2.isActive(), false);
});

test('mutation negative: runUiPass clock and callback failures propagate fail-closed with deterministic finally restore', () => {
  const gl1 = createMockGl();
  const clockBoom = new Error('clock failed on entry');
  let clockCalls = 0;
  let callbackRan = false;
  const guard1 = createGlStateGuard({
    gl: gl1,
    snapshotKeys: ['BLEND'],
    now: () => {
      clockCalls += 1;
      throw clockBoom;
    },
  });
  assert.equal(captureError(() => guard1.runUiPass(() => {
    callbackRan = true;
    return 'fallback-result';
  })), clockBoom);
  assert.equal(callbackRan, false, 'callback fallback never runs when entry clock fails');
  assert.equal(clockCalls, 1);
  assert.equal(guard1.getStats().beforeCount, 0, 'no snapshot/UI pass started after clock failure');

  const gl2 = createMockGl();
  const lateClockBoom = new Error('clock failed after callback');
  let tick = 0;
  const guard2 = createGlStateGuard({
    gl: gl2,
    snapshotKeys: ['BLEND'],
    now: () => {
      tick += 1;
      if (tick === 2) throw lateClockBoom;
      return 100;
    },
  });
  assert.equal(captureError(() => guard2.runUiPass(() => 'must-not-return')), lateClockBoom);
  assert.equal(gl2.getParameter(C.BLEND), false, 'finally restores pre-pass GL state even when clock throws');
  assert.equal(guard2.getStats().activeDepth, 0);

  const gl3 = createMockGl();
  const cbBoom = new Error('callback boom');
  const restoreBoom = new Error('depthMask restore boom');
  const originalDepthMask = gl3.depthMask.bind(gl3);
  gl3.depthMask = (flag) => {
    if (flag === true) throw restoreBoom;
    return originalDepthMask(flag);
  };
  const guard3 = createGlStateGuard({ gl: gl3, snapshotKeys: ['DEPTH_WRITEMASK'] });
  const err3 = captureError(() => guard3.runUiPass(() => {
    throw cbBoom;
  }));
  assert.equal(err3.code, 'GL_STATE_CALLBACK_AND_RESTORE_FAILED');
  assert.equal(err3.cause, cbBoom);
  assert.equal(err3.restoreError.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(err3.restoreError.cause, restoreBoom);
  assert.equal(guard3.getStats().failures, 1);
  assert.equal(guard3.getStats().activeDepth, 0);

  const gl4 = createMockGl();
  gl4.state.set(C.BLEND, false);
  const guard4 = createGlStateGuard({ gl: gl4, snapshotKeys: ['BLEND'] });
  assert.equal(captureError(() => guard4.runUiPass(() => {
    throw 0;
  })), 0, 'falsy thrown value is rethrown verbatim without truthiness fallback');
  assert.equal(gl4.getParameter(C.BLEND), false);
  assert.equal(guard4.getStats().activeDepth, 0);
});

test('mutation negative: afterUiPass rejects non-array snapshot and foreign array entries restore nothing silently', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['DEPTH_TEST'] });
  assert.throws(() => guard.afterUiPass('corrupt'), (err) => err instanceof TypeError);
  assert.throws(() => guard.afterUiPass({ length: 0 }), (err) => err instanceof TypeError);
  assert.equal(guard.getStats().snapshotRestores, 0, 'invalid argument rejected before restore begins');

  assert.throws(() => guard.runUiPass('not a function'), (err) => err instanceof TypeError);
  assert.throws(() => createGlStateGuard({ gl, snapshotKeys: 123 }), (err) => err instanceof TypeError);
  assert.throws(() => createGlStateGuard(null), (err) => err instanceof TypeError);

  const viewportGl = createMockGl();
  const guard2 = createGlStateGuard({ gl: viewportGl, snapshotKeys: ['VIEWPORT'] });
  viewportGl.getParameter = (p) => (p === C.VIEWPORT ? [1, 2] : null);
  guard2.beforeUiPass();
  const err = captureError(() => guard2.afterUiPass());
  assert.equal(err.name, 'GlStateRestoreError');
  assert.equal(err.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(err.cause.message, 'GL state guard cannot restore VIEWPORT: invalid snapshot value');
  assert.equal(err.errors.length, 1);
  assert.equal(err.errors[0].name, 'VIEWPORT');
  assert.equal(err.errors[0].param, C.VIEWPORT);
  assert.equal(guard2.isActive(), false);
  assert.equal(guard2.getStats().restoreErrors, 1);
});
