import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlStateGuard } from '../../src/air-platform/gl-state-guard.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';

function catchRestoreError(fn) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, `expected aggregated Error, got ${caught}`);
  assert.equal(caught.name, 'GlStateRestoreError');
  assert.equal(caught.code, 'GL_STATE_RESTORE_ERRORS');
  return caught;
}

test('P2-1: partial applyUiState failure restores pre-pass GL state before rethrowing', () => {
  const gl = createMockGl();
  // 3D 状态：BLEND=false、DEPTH_TEST=true、CULL_FACE=true（mock 默认）。
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST', 'CULL_FACE'] });

  const originalBlend = gl.blendFuncSeparate.bind(gl);
  let blendCalls = 0;
  gl.blendFuncSeparate = (...args) => {
    blendCalls += 1;
    if (blendCalls === 1) throw new Error('blendFuncSeparate boom');
    return originalBlend(...args);
  };

  let caught = null;
  try {
    guard.beforeUiPass();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.match(caught.message, /blendFuncSeparate boom/);
  assert.equal(guard.isActive(), false);
  assert.equal(guard.getStats().activeDepth, 0);

  // 恢复已运行的 disable(DEPTH_TEST)/enable(BLEND)：不再泄漏 UI 状态。
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(gl.getParameter(C.DEPTH_TEST), true);
  assert.equal(gl.getParameter(C.CULL_FACE), true);
  assert.equal(guard.getStats().snapshotRestores, 1);
  assert.equal(guard.getStats().restoreErrors, 0);

  // 后续干净 pass 仍可用。
  guard.beforeUiPass();
  assert.equal(guard.isActive(), true);
  guard.afterUiPass();
  assert.equal(gl.getParameter(C.BLEND), false);
});

test('P2-1: apply failure plus restore failure throws typed GL_STATE_APPLY_AND_RESTORE_FAILED with both causes', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST'] });

  const blendBoom = new Error('blend boom');
  let blendCalls = 0;
  const originalBlend = gl.blendFuncSeparate.bind(gl);
  gl.blendFuncSeparate = (...args) => {
    blendCalls += 1;
    if (blendCalls === 1) throw blendBoom;
    return originalBlend(...args);
  };
  const originalEnable = gl.enable.bind(gl);
  gl.enable = (...args) => {
    if (args[0] === C.DEPTH_TEST) throw new Error('enable DEPTH_TEST boom');
    return originalEnable(...args);
  };

  assert.throws(() => guard.beforeUiPass(), (err) => {
    assert.equal(err.code, 'GL_STATE_APPLY_AND_RESTORE_FAILED');
    assert.equal(err.cause, blendBoom);
    assert.equal(err.restoreError.code, 'GL_STATE_RESTORE_ERRORS');
    return true;
  });
  assert.equal(guard.isActive(), false);
  assert.equal(guard.getStats().snapshotRestores, 1);
  assert.equal(guard.getStats().restoreErrors, 1);
});

test('P2-2: null entry before a valid entry does not block its restore', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, true);
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });

  const caught = catchRestoreError(() => guard.afterUiPass([
    null,
    { name: 'BLEND', param: C.BLEND, value: false },
  ]));
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].name, 'SNAPSHOT_ENTRY');
  assert.equal(caught.errors[0].param, null);
  assert.ok(caught.errors[0].error instanceof Error);
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().restoreErrors, 1);
  assert.equal(guard.getStats().snapshotRestores, 1);
});

test('P2-2: null entry after a valid entry does not block its restore', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, true);
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });

  const caught = catchRestoreError(() => guard.afterUiPass([
    { name: 'BLEND', param: C.BLEND, value: false },
    null,
  ]));
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].name, 'SNAPSHOT_ENTRY');
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().restoreErrors, 1);
});

test('P2-2: entry whose name getter throws is aggregated, others still restore', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, true);
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });

  const hostile = {};
  Object.defineProperty(hostile, 'name', {
    enumerable: true,
    get() {
      throw new Error('name getter boom');
    },
  });

  const caught = catchRestoreError(() => guard.afterUiPass([
    { name: 'BLEND', param: C.BLEND, value: false },
    hostile,
  ]));
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].name, 'SNAPSHOT_ENTRY');
  assert.match(caught.errors[0].error.message, /name getter boom/);
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().restoreErrors, 1);
});

test('P2-2: blend entry whose value getter throws does not block other restores or blend group', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, true);
  gl.state.set(C.BLEND_SRC_RGB, 999);
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });

  const hostileBlend = { name: 'BLEND_SRC_RGB', param: C.BLEND_SRC_RGB };
  Object.defineProperty(hostileBlend, 'value', {
    enumerable: true,
    get() {
      throw new Error('blend value getter boom');
    },
  });

  const fake = [
    { name: 'BLEND', param: C.BLEND, value: false },
    { name: 'BLEND_DST_RGB', param: C.BLEND_DST_RGB, value: 0 },
    { name: 'BLEND_SRC_ALPHA', param: C.BLEND_SRC_ALPHA, value: C.ONE },
    { name: 'BLEND_DST_ALPHA', param: C.BLEND_DST_ALPHA, value: 0 },
    hostileBlend,
  ];

  const caught = catchRestoreError(() => guard.afterUiPass(fake));
  assert.ok(caught.errors.length >= 1);
  assert.ok(caught.errors.length >= 1);
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().restoreErrors, caught.errors.length);
});

test('P2-2: undefined and primitive entries are each aggregated as SNAPSHOT_ENTRY', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, true);
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });

  const caught = catchRestoreError(() => guard.afterUiPass([
    undefined,
    42,
    'BLEND',
    { name: 'BLEND', param: C.BLEND, value: false },
  ]));
  assert.equal(caught.errors.length, 3);
  assert.ok(caught.errors.every((e) => e.name === 'SNAPSHOT_ENTRY'));
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().restoreErrors, 3);
});
