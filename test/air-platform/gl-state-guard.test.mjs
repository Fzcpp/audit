import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SNAPSHOT_PARAMS,
  createGlStateGuard,
} from '../../src/air-platform/gl-state-guard.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';

function opsSince(gl, startIndex) {
  return gl.calls.slice(startIndex).filter((c) => c[0] !== 'getParameter');
}

function readStateViaGetParameter(gl) {
  const state = {};
  for (const name of SNAPSHOT_PARAMS) state[name] = gl.getParameter(C[name]);
  return state;
}

function readMockState(gl) {
  const state = {};
  for (const name of SNAPSHOT_PARAMS) {
    const value = gl.state.get(C[name]);
    state[name] = Array.isArray(value) ? value.slice() : value;
  }
  return state;
}

function seedCustom3dState(gl) {
  gl.state.set(C.VIEWPORT, [10, 20, 640, 480]);
  gl.state.set(C.SCISSOR_TEST, true);
  gl.state.set(C.BLEND, false);
  gl.state.set(C.BLEND_SRC_RGB, C.SRC_ALPHA);
  gl.state.set(C.BLEND_DST_RGB, C.ONE_MINUS_SRC_ALPHA);
  gl.state.set(C.BLEND_SRC_ALPHA, C.SRC_ALPHA);
  gl.state.set(C.BLEND_DST_ALPHA, C.ONE_MINUS_SRC_ALPHA);
  gl.state.set(C.COLOR_WRITEMASK, [true, false, true, false]);
  gl.state.set(C.DEPTH_WRITEMASK, false);
  gl.state.set(C.DEPTH_TEST, true);
  gl.state.set(C.CULL_FACE, true);
  gl.state.set(C.STENCIL_TEST, true);
  gl.state.set(C.FRAMEBUFFER_BINDING, { id: 'target-fbo' });
}

test('SNAPSHOT_PARAMS is frozen and lists the state parameters restored after a UI pass', () => {
  assert.equal(Object.isFrozen(SNAPSHOT_PARAMS), true);
  for (const name of ['VIEWPORT', 'BLEND', 'COLOR_WRITEMASK', 'DEPTH_WRITEMASK', 'DEPTH_TEST', 'CULL_FACE', 'STENCIL_TEST', 'FRAMEBUFFER_BINDING']) {
    assert.ok(SNAPSHOT_PARAMS.includes(name), `expected ${name} in SNAPSHOT_PARAMS`);
  }
});

test('mock gl follows the WebGL2 API surface: no setParameter, state-mutating enable/disable/blendFuncSeparate', () => {
  const gl = createMockGl();
  assert.equal('setParameter' in gl, false);
  gl.disable(C.DEPTH_TEST);
  assert.equal(gl.getParameter(C.DEPTH_TEST), false);
  gl.enable(C.STENCIL_TEST);
  assert.equal(gl.getParameter(C.STENCIL_TEST), true);
  gl.blendFuncSeparate(C.SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA, 0);
  assert.equal(gl.getParameter(C.BLEND_SRC_RGB), C.SRC_ALPHA);
  assert.equal(gl.getParameter(C.BLEND_DST_RGB), C.ONE);
  assert.equal(gl.getParameter(C.BLEND_SRC_ALPHA), C.ONE_MINUS_SRC_ALPHA);
  assert.equal(gl.getParameter(C.BLEND_DST_ALPHA), 0);
  gl.colorMask(true, false, true, false);
  assert.deepEqual(gl.getParameter(C.COLOR_WRITEMASK), [true, false, true, false]);
  gl.depthMask(false);
  assert.equal(gl.getParameter(C.DEPTH_WRITEMASK), false);
});

test('beforeUiPass applies UI state in the required order', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  guard.beforeUiPass();
  assert.deepEqual(gl.calls, [
    ['viewport', 0, 0, 1280, 720],
    ['disable', C.DEPTH_TEST],
    ['disable', C.CULL_FACE],
    ['disable', C.STENCIL_TEST],
    ['enable', C.BLEND],
    ['blendFuncSeparate', C.ONE, C.ONE_MINUS_SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA],
    ['colorMask', true, true, true, true],
    ['depthMask', false],
    ['bindFramebuffer', C.FRAMEBUFFER, null],
  ]);
});

test('stencil:false leaves STENCIL_TEST untouched during the UI pass', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [], stencil: false });
  guard.beforeUiPass();
  const ops = gl.calls;
  assert.equal(ops.some((c) => c[0] === 'disable' && c[1] === C.STENCIL_TEST), false);
  assert.equal(ops.filter((c) => c[0] === 'disable').length, 2);
  assert.deepEqual(ops.filter((c) => c[0] === 'disable').map((c) => c[1]), [C.DEPTH_TEST, C.CULL_FACE]);
});

test('explicit width/height override viewport dimensions; canvas size is the fallback', () => {
  const gl1 = createMockGl();
  const guard1 = createGlStateGuard({ gl: gl1, snapshotKeys: [], width: 320, height: 240 });
  guard1.beforeUiPass();
  assert.deepEqual(gl1.calls[0], ['viewport', 0, 0, 320, 240]);

  const gl2 = createMockGl({ drawingBufferWidth: undefined, drawingBufferHeight: undefined, canvasWidth: 640, canvasHeight: 360 });
  delete gl2.drawingBufferWidth;
  delete gl2.drawingBufferHeight;
  const guard2 = createGlStateGuard({ gl: gl2, snapshotKeys: [] });
  guard2.beforeUiPass();
  assert.deepEqual(gl2.calls[0], ['viewport', 0, 0, 640, 360]);
});

test('default snapshot captures every SNAPSHOT_PARAMS value via getParameter and restores all via real WebGL2 APIs', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  const initial = readMockState(gl);

  const guard = createGlStateGuard({ gl });
  guard.beforeUiPass();

  const gets = gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]);
  assert.equal(gets.length, SNAPSHOT_PARAMS.length);
  assert.deepEqual(gets, SNAPSHOT_PARAMS.map((name) => C[name]));

  const mark = gl.calls.length;
  guard.afterUiPass();
  const restoreCalls = gl.calls.slice(mark);

  assert.deepEqual(restoreCalls, [
    ['bindFramebuffer', C.FRAMEBUFFER, { id: 'target-fbo' }],
    ['enable', C.STENCIL_TEST],
    ['enable', C.CULL_FACE],
    ['enable', C.DEPTH_TEST],
    ['depthMask', false],
    ['colorMask', true, false, true, false],
    ['blendFuncSeparate', C.SRC_ALPHA, C.ONE_MINUS_SRC_ALPHA, C.SRC_ALPHA, C.ONE_MINUS_SRC_ALPHA],
    ['disable', C.BLEND],
    ['enable', C.SCISSOR_TEST],
    ['viewport', 10, 20, 640, 480],
  ]);
  assert.deepEqual(readMockState(gl), initial);
});

test('custom snapshotKeys limits capture and restore to listed parameters', () => {
  const gl = createMockGl();
  gl.state.set(C.SCISSOR_TEST, true);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['SCISSOR_TEST', 'BLEND'] });
  guard.beforeUiPass();
  assert.deepEqual(
    gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]),
    [C.SCISSOR_TEST, C.BLEND],
  );
  const mark = gl.calls.length;
  guard.afterUiPass();
  assert.deepEqual(gl.calls.slice(mark), [
    ['disable', C.BLEND],
    ['enable', C.SCISSOR_TEST],
  ]);
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(gl.getParameter(C.SCISSOR_TEST), true);
});

test('snapshotKeys: false disables snapshot capture and restore entirely', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: false });
  guard.beforeUiPass();
  assert.equal(gl.calls.some((c) => c[0] === 'getParameter'), false);
  const mark = gl.calls.length;
  guard.afterUiPass();
  assert.equal(gl.calls.length, mark);
  assert.equal(guard.getStats().snapshotCaptures, 0);
  assert.equal(guard.getStats().snapshotRestores, 1);
});

test('snapshot of any blend factor captures the full four-factor group and restores with one blendFuncSeparate call', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND_SRC_RGB, C.SRC_ALPHA);
  gl.state.set(C.BLEND_DST_RGB, C.ONE_MINUS_SRC_ALPHA);
  gl.state.set(C.BLEND_SRC_ALPHA, 0);
  gl.state.set(C.BLEND_DST_ALPHA, 0);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND_SRC_RGB'] });
  guard.beforeUiPass();
  const gets = gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]);
  assert.deepEqual(gets, [C.BLEND_SRC_RGB, C.BLEND_DST_RGB, C.BLEND_SRC_ALPHA, C.BLEND_DST_ALPHA]);
  const mark = gl.calls.length;
  guard.afterUiPass();
  assert.deepEqual(gl.calls.slice(mark), [
    ['blendFuncSeparate', C.SRC_ALPHA, C.ONE_MINUS_SRC_ALPHA, 0, 0],
  ]);
  assert.equal(gl.getParameter(C.BLEND_SRC_RGB), C.SRC_ALPHA);
  assert.equal(gl.getParameter(C.BLEND_DST_RGB), C.ONE_MINUS_SRC_ALPHA);
  assert.equal(gl.getParameter(C.BLEND_SRC_ALPHA), 0);
  assert.equal(gl.getParameter(C.BLEND_DST_ALPHA), 0);
});

test('boolean capabilities beyond the default list restore with enable/disable', () => {
  const gl = createMockGl();
  gl.state.set(C.RASTERIZER_DISCARD, true);
  gl.state.set(C.DITHER, false);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['RASTERIZER_DISCARD', 'DITHER'] });
  guard.beforeUiPass();
  const mark = gl.calls.length;
  guard.afterUiPass();
  assert.deepEqual(gl.calls.slice(mark), [
    ['disable', C.DITHER],
    ['enable', C.RASTERIZER_DISCARD],
  ]);
  assert.equal(gl.getParameter(C.RASTERIZER_DISCARD), true);
  assert.equal(gl.getParameter(C.DITHER), false);
});

test('default runUiPass returns the callback result without throwing and restores all 13 getParameter values', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl });
  const before = readStateViaGetParameter(gl);
  assert.equal(Object.keys(before).length, SNAPSHOT_PARAMS.length);

  let observedDuringPass = null;
  let insideState = null;
  const result = guard.runUiPass((g) => {
    observedDuringPass = opsSince(g, 0).length;
    insideState = {
      depthTest: g.getParameter(C.DEPTH_TEST),
      cullFace: g.getParameter(C.CULL_FACE),
      stencilTest: g.getParameter(C.STENCIL_TEST),
      blend: g.getParameter(C.BLEND),
      depthMask: g.getParameter(C.DEPTH_WRITEMASK),
      viewport: g.getParameter(C.VIEWPORT),
      blendSrcRgb: g.getParameter(C.BLEND_SRC_RGB),
      blendDstRgb: g.getParameter(C.BLEND_DST_RGB),
    };
    return 'drawn';
  });

  assert.equal(result, 'drawn');
  assert.equal(observedDuringPass, 9);
  assert.deepEqual(insideState, {
    depthTest: false,
    cullFace: false,
    stencilTest: false,
    blend: true,
    depthMask: false,
    viewport: [0, 0, 1280, 720],
    blendSrcRgb: C.ONE,
    blendDstRgb: C.ONE_MINUS_SRC_ALPHA,
  });
  assert.deepEqual(gl.calls[gl.calls.length - 1], ['viewport', 10, 20, 640, 480]);

  const after = readStateViaGetParameter(gl);
  assert.deepEqual(after, before);
  for (const name of SNAPSHOT_PARAMS) {
    assert.deepEqual(after[name], before[name], `${name} must equal its pre-pass value`);
  }
  const stats = guard.getStats();
  assert.equal(stats.uiPassCount, 1);
  assert.equal(stats.beforeCount, 1);
  assert.equal(stats.afterCount, 1);
  assert.equal(stats.snapshotCaptures, 1);
  assert.equal(stats.snapshotRestores, 1);
  assert.equal(stats.restoreErrors, 0);
  assert.equal(stats.failures, 0);
  assert.equal(stats.activeDepth, 0);
});

test('runUiPass restores all 13 getParameter values and rethrows the exact callback error when the callback throws', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl });
  const before = readStateViaGetParameter(gl);
  const boom = new Error('ui draw exploded');
  let thrown = null;
  try {
    guard.runUiPass(() => {
      throw boom;
    });
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown, boom);
  assert.deepEqual(gl.calls[gl.calls.length - 1], ['viewport', 10, 20, 640, 480]);
  const after = readStateViaGetParameter(gl);
  assert.deepEqual(after, before);
  const stats = guard.getStats();
  assert.equal(stats.failures, 1);
  assert.equal(stats.snapshotRestores, 1);
  assert.equal(stats.restoreErrors, 0);
  assert.equal(stats.activeDepth, 0);
});

test('restoreSnapshot continues restoring remaining items when one item fails and throws an aggregated error', () => {
  const gl = createMockGl();
  gl.state.set(C.COLOR_WRITEMASK, [false, true, false, true]);
  gl.state.set(C.STENCIL_TEST, true);
  const initial = readMockState(gl);

  const guard = createGlStateGuard({ gl });
  guard.beforeUiPass();
  gl.colorMask = () => {
    gl.calls.push(['colorMask', 'threw']);
    throw new Error('colorMask failed');
  };

  const mark = gl.calls.length;
  let caught = null;
  try {
    guard.afterUiPass();
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof Error);
  assert.equal(caught.name, 'GlStateRestoreError');
  assert.equal(caught.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].name, 'COLOR_WRITEMASK');
  assert.equal(caught.errors[0].param, C.COLOR_WRITEMASK);
  assert.equal(caught.errors[0].error.message, 'colorMask failed');
  assert.match(caught.message, /COLOR_WRITEMASK/);

  assert.deepEqual(gl.calls.slice(mark), [
    ['bindFramebuffer', C.FRAMEBUFFER, { id: 'initial-fbo' }],
    ['enable', C.STENCIL_TEST],
    ['enable', C.CULL_FACE],
    ['enable', C.DEPTH_TEST],
    ['depthMask', true],
    ['colorMask', 'threw'],
    ['blendFuncSeparate', C.ONE, 0, C.ONE, 0],
    ['disable', C.BLEND],
    ['disable', C.SCISSOR_TEST],
    ['viewport', 0, 0, 1280, 720],
  ]);

  const after = readMockState(gl);
  assert.deepEqual(after.COLOR_WRITEMASK, [true, true, true, true], 'failed item stays at UI pass state');
  for (const name of SNAPSHOT_PARAMS) {
    if (name === 'COLOR_WRITEMASK') continue;
    assert.deepEqual(after[name], initial[name], `${name} should still be restored`);
  }
  const stats = guard.getStats();
  assert.equal(stats.snapshotRestores, 1);
  assert.equal(stats.restoreErrors, 1);
});

test('runUiPass reports callback + restore failure typed error with cause/restoreError and still restores the rest', () => {
  const gl = createMockGl();
  gl.state.set(C.VIEWPORT, [5, 6, 700, 500]);
  const originalColorMask = gl.colorMask.bind(gl);
  let colorMaskCalls = 0;
  gl.colorMask = (...args) => {
    colorMaskCalls += 1;
    if (colorMaskCalls >= 2) {
      gl.calls.push(['colorMask', 'threw']);
      throw new Error('colorMask failed');
    }
    return originalColorMask(...args);
  };
  const guard = createGlStateGuard({ gl });
  const boom = new Error('draw blew up');
  let thrown = null;
  try {
    guard.runUiPass(() => {
      throw boom;
    });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error);
  assert.equal(thrown.code, 'GL_STATE_CALLBACK_AND_RESTORE_FAILED');
  assert.equal(thrown.message, 'GL state guard callback failed and state restore failed: draw blew up');
  assert.equal(thrown.cause, boom);
  assert.ok(thrown.restoreError instanceof Error);
  assert.equal(thrown.restoreError.name, 'GlStateRestoreError');
  assert.equal(thrown.restoreError.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(thrown.restoreError.cause.message, 'colorMask failed');
  assert.equal(thrown.restoreError.errors.length, 1);
  assert.equal(thrown.restoreError.errors[0].name, 'COLOR_WRITEMASK');
  assert.equal(thrown.restoreError.errors[0].param, C.COLOR_WRITEMASK);
  assert.equal(thrown.restoreError.errors[0].error.message, 'colorMask failed');
  const after = readMockState(gl);
  assert.deepEqual(after.VIEWPORT, [5, 6, 700, 500]);
  assert.deepEqual(after.BLEND, false);
  assert.deepEqual(after.BLEND_SRC_RGB, C.ONE);
  assert.deepEqual(after.BLEND_DST_RGB, 0);
  assert.deepEqual(after.FRAMEBUFFER_BINDING, { id: 'initial-fbo' });
  assert.equal(after.DEPTH_TEST, true);
  assert.equal(after.CULL_FACE, true);
  const stats = guard.getStats();
  assert.equal(stats.failures, 1);
  assert.equal(stats.snapshotRestores, 1);
  assert.equal(stats.restoreErrors, 1);
  assert.equal(stats.activeDepth, 0);
});

test('unsupported snapshot parameters are reported in the aggregated error without blocking other restores', () => {
  const gl = createMockGl();
  gl.state.set(0x0d33, 4096);
  gl.state.set(C.VIEWPORT, [3, 4, 500, 400]);
  const guard = createGlStateGuard({ gl, snapshotKeys: [0x0d33, 'VIEWPORT'] });
  guard.beforeUiPass();
  let caught = null;
  try {
    guard.afterUiPass();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught.name, 'GlStateRestoreError');
  assert.equal(caught.code, 'GL_STATE_RESTORE_ERRORS');
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].param, 0x0d33);
  assert.match(caught.errors[0].error.message, /unsupported WebGL2 parameter/);
  assert.deepEqual(gl.getParameter(C.VIEWPORT), [3, 4, 500, 400]);
});

test('runUiPass rejects non-function callbacks without touching GL state', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  assert.throws(() => guard.runUiPass(null), TypeError);
  assert.equal(gl.calls.length, 0);
  assert.equal(guard.getStats().uiPassCount, 0);
});

test('nested before/after passes restore snapshots LIFO', () => {
  const gl = createMockGl();
  gl.state.set(C.BLEND, false);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  const outer = guard.beforeUiPass();
  assert.equal(guard.isActive(), true);
  assert.equal(gl.getParameter(C.BLEND), true);
  const inner = guard.beforeUiPass();
  assert.equal(guard.getStats().activeDepth, 2);
  const mark = gl.calls.length;
  guard.afterUiPass(); // pops inner, whose snapshot captured BLEND=true
  assert.deepEqual(gl.calls.slice(mark), [['enable', C.BLEND]]);
  assert.equal(gl.getParameter(C.BLEND), true);
  assert.equal(guard.getStats().activeDepth, 1);
  const mark2 = gl.calls.length;
  guard.afterUiPass(outer);
  assert.deepEqual(gl.calls.slice(mark2), [['disable', C.BLEND]]);
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.equal(guard.getStats().activeDepth, 0);
  assert.equal(guard.isActive(), false);
  assert.ok(inner);
});

test('timing stats use the injected clock and resetStats clears counters', () => {
  const gl = createMockGl();
  let t = 100;
  const guard = createGlStateGuard({ gl, snapshotKeys: [], now: () => t });
  guard.runUiPass(() => {
    t += 5;
  });
  guard.runUiPass(() => {
    t += 12;
  });
  let stats = guard.getStats();
  assert.equal(stats.lastRunMs, 12);
  assert.equal(stats.totalRunMs, 17);
  assert.equal(stats.maxRunMs, 12);
  assert.equal(stats.uiPassCount, 2);
  guard.resetStats();
  stats = guard.getStats();
  assert.equal(stats.uiPassCount, 0);
  assert.equal(stats.lastRunMs, null);
  assert.equal(stats.totalRunMs, 0);
});

test('guard validates gl option', () => {
  assert.throws(() => createGlStateGuard({ gl: null }), TypeError);
  assert.throws(() => createGlStateGuard(null), TypeError);
  assert.throws(() => createGlStateGuard({}), TypeError);
});
