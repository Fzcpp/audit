import test from 'node:test';
import assert from 'node:assert/strict';

import { SNAPSHOT_PARAMS, createGlStateGuard } from '../../src/air-platform/gl-state-guard.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';
import {
  createMockGL as createPresenterGl,
  createFakeHostCanvas,
  GL as PGL,
} from '../air-canvas-host/helpers.mjs';

// M451 rework: gl-state-guard protects the external renderer GL boundary, so it
// must keep live getParameter capture — an external writer can hold pre-saved
// raw method references or write through paths no JS wrapper sees, and a cached
// snapshot would restore stale state over the renderer's live state. These rows
// pin that contract (including the boot letterbox viewport proxy), and pin that
// texture-presenter's viewport reads stay live and proxy-safe.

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

function readSnapshotState(gl) {
  const out = {};
  for (const name of SNAPSHOT_PARAMS) out[name] = gl.getParameter(C[name]);
  return out;
}

test('guard: external writer using pre-saved raw GL methods is restored to live state, never a stale cache', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  // Pre-saved raw references, captured before the guard is even constructed.
  const rawEnable = gl.enable;
  const rawDisable = gl.disable;
  const rawViewport = gl.viewport;
  const rawBindFramebuffer = gl.bindFramebuffer;

  const guard = createGlStateGuard({ gl });
  guard.beforeUiPass();
  guard.afterUiPass();

  // External renderer mutates GL through the raw references (unwrapped path).
  rawEnable(C.BLEND);
  rawDisable(C.DEPTH_TEST);
  rawViewport(11, 22, 333, 444);
  rawBindFramebuffer(C.FRAMEBUFFER, { id: 'external-fbo' });
  const liveBefore = readSnapshotState(gl);

  const saved = guard.beforeUiPass();
  guard.afterUiPass(saved);
  const liveAfter = readSnapshotState(gl);

  for (const name of SNAPSHOT_PARAMS) {
    assert.deepEqual(liveAfter[name], liveBefore[name], `${name} must restore the live external value`);
  }
  assert.equal(liveAfter.BLEND, true);
  assert.equal(liveAfter.DEPTH_TEST, false);
  assert.deepEqual(liveAfter.VIEWPORT, [11, 22, 333, 444]);
  assert.deepEqual(liveAfter.FRAMEBUFFER_BINDING, { id: 'external-fbo' });
});

test('guard: repeated UI passes with external raw writes between frames restore every field exactly', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  const rawColorMask = gl.colorMask;
  const rawBlendFuncSeparate = gl.blendFuncSeparate;
  const guard = createGlStateGuard({ gl });

  for (let frame = 0; frame < 3; frame += 1) {
    rawColorMask(frame % 2 === 0, true, frame % 2 === 1, true);
    rawBlendFuncSeparate(C.ONE, C.ONE, C.ONE, C.ONE);
    gl.viewport(frame + 1, frame + 2, 300 + frame, 200 + frame);
    const liveBefore = readSnapshotState(gl);
    guard.runUiPass((g) => {
      assert.equal(g.getParameter(C.BLEND), true);
      assert.equal(g.getParameter(C.DEPTH_TEST), false);
      assert.deepEqual(g.getParameter(C.VIEWPORT), [0, 0, 1280, 720]);
    });
    const liveAfter = readSnapshotState(gl);
    for (const name of SNAPSHOT_PARAMS) {
      assert.deepEqual(liveAfter[name], liveBefore[name], `${name} restored on frame ${frame}`);
    }
  }
  assert.equal(guard.getStats().restoreErrors, 0);
});

test('guard: pre-installed letterbox viewport proxy is never wrapped and its marker survives', () => {
  const gl = createMockGl();
  const rawViewport = gl.viewport;
  const proxyState = { wrapped: null, wrappedScissor: null };
  const proxy = function letterboxViewport(x, y, w, h) {
    return rawViewport.call(gl, x, y, Math.round(w * 0.5), Math.round(h * 0.5));
  };
  Object.defineProperty(proxy, '__airViewportProxyState', { value: proxyState, configurable: true });
  gl.viewport = proxy;
  gl.__airViewportProxyState = proxyState;

  const guard = createGlStateGuard({ gl, snapshotKeys: ['VIEWPORT'] });
  proxy(0, 0, 800, 600);
  const liveBefore = gl.getParameter(C.VIEWPORT);
  assert.deepEqual(liveBefore, [0, 0, 400, 300]);

  guard.beforeUiPass();
  assert.equal(gl.viewport, proxy, 'guard must not replace the boot viewport proxy');
  assert.equal(gl.viewport.__airViewportProxyState, proxyState, 'proxy dispose marker stays intact');
  guard.afterUiPass();
  assert.equal(gl.viewport, proxy, 'proxy identity preserved after restore');
  assert.equal(gl.getParameter(C.VIEWPORT)[2], 200, 'baseline guard restores through the proxy method');
});

test('guard: pre-installed letterbox proxy capture records the applied (post-proxy) viewport, not raw args', () => {
  const gl = createMockGl();
  const rawViewport = gl.viewport;
  const proxyState = { wrapped: null };
  const proxy = function letterboxViewport(x, y, w, h) {
    return rawViewport.call(gl, x, y, Math.round(w * 0.5), Math.round(h * 0.5));
  };
  Object.defineProperty(proxy, '__airViewportProxyState', { value: proxyState, configurable: true });
  gl.viewport = proxy;

  const guard = createGlStateGuard({ gl, snapshotKeys: ['VIEWPORT'] });
  proxy(0, 0, 800, 600);
  const saved = guard.beforeUiPass();
  const entry = saved.find((e) => e.name === 'VIEWPORT');
  assert.deepEqual(entry.value, [0, 0, 400, 300], 'captured value is the proxy-applied viewport from getParameter');
  guard.afterUiPass(saved);
  assert.equal(gl.viewport, proxy);
});

test('guard: frozen gl object still restores through the live getParameter path', () => {
  const gl = Object.freeze(createMockGl());
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'VIEWPORT'] });
  assert.doesNotThrow(() => guard.beforeUiPass());
  guard.afterUiPass();
  assert.equal(guard.getStats().restoreErrors, 0);
});

test('presenter: viewport reads poll live getParameter, so external viewport changes take effect immediately', () => {
  const gl = createPresenterGl();
  const presenter = createCanvasTexturePresenter({ gl });

  gl.viewport(0, 0, 800, 600);
  const first = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(first.slice(0, 4)), [0, 0, 800, 600]);

  gl.viewport(0, 0, 320, 180);
  const second = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(second.slice(0, 4)), [0, 0, 320, 180]);

  const viewportQueries = gl.callsTo('getParameter').filter((c) => c.args[0] === PGL.VIEWPORT).length;
  presenter.buildQuadInstance({});
  presenter.buildQuadInstance({});
  assert.equal(
    gl.callsTo('getParameter').filter((c) => c.args[0] === PGL.VIEWPORT).length,
    viewportQueries + 2,
    'each default-rect build reads the live GL viewport (no stale cache)',
  );
});

test('presenter: letterbox viewport proxy is left intact and its applied viewport is read correctly', () => {
  const gl = createPresenterGl();
  const presenter = createCanvasTexturePresenter({ gl });
  const rawViewport = gl.viewport;
  const proxyState = { wrapped: null };
  const proxy = function letterboxViewport(x, y, w, h) {
    return rawViewport.call(gl, x, y, Math.round(w * 0.5), Math.round(h * 0.5));
  };
  Object.defineProperty(proxy, '__airViewportProxyState', { value: proxyState, configurable: true });
  gl.viewport = proxy;

  proxy(0, 0, 800, 600);
  const p1 = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(p1.slice(0, 4)), [0, 0, 400, 300]);
  assert.equal(gl.viewport, proxy, 'presenter never wraps the letterbox proxy');

  proxy(0, 0, 640, 360);
  const p2 = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(p2.slice(0, 4)), [0, 0, 320, 180]);
  assert.equal(gl.viewport, proxy);
});

function countCallsByOp(calls) {
  const counts = {};
  for (const call of calls) {
    counts[call[0]] = (counts[call[0]] || 0) + 1;
  }
  return counts;
}

function createSpyGl() {
  const gl = createMockGl();
  const spyCalls = [];
  const methods = [
    'getParameter',
    'enable',
    'disable',
    'viewport',
    'blendFuncSeparate',
    'colorMask',
    'depthMask',
    'bindFramebuffer',
  ];
  for (const name of methods) {
    const original = gl[name];
    gl[name] = function spy(...args) {
      spyCalls.push([name, ...args]);
      return original.apply(this, args);
    };
  }
  return { gl, spyCalls };
}

test('guard spy-GL: default before/after pass issues exact getParameter and mutator call counts once', () => {
  const { gl, spyCalls } = createSpyGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl });

  spyCalls.length = 0;
  const saved = guard.beforeUiPass();
  assert.equal(saved.length, SNAPSHOT_PARAMS.length);
  assert.deepEqual(
    spyCalls.filter((c) => c[0] === 'getParameter').map((c) => c[1]),
    SNAPSHOT_PARAMS.map((name) => C[name]),
    'capture reads each default param live exactly once in SNAPSHOT_PARAMS order',
  );
  assert.deepEqual(countCallsByOp(spyCalls), {
    getParameter: 13,
    viewport: 1,
    disable: 3,
    enable: 1,
    blendFuncSeparate: 1,
    colorMask: 1,
    depthMask: 1,
    bindFramebuffer: 1,
  });

  spyCalls.length = 0;
  guard.afterUiPass(saved);
  assert.deepEqual(countCallsByOp(spyCalls), {
    bindFramebuffer: 1,
    enable: 4,
    disable: 1,
    depthMask: 1,
    colorMask: 1,
    blendFuncSeparate: 1,
    viewport: 1,
  }, 'restore issues one write per restorable param and a single merged blendFuncSeparate');
  assert.deepEqual(spyCalls, [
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
  ], 'reverse restore order and captured values are preserved');
});

test('guard spy-GL: unchanged next pass still reads live GL and never serves a stale cached snapshot', () => {
  const { gl, spyCalls } = createSpyGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'DEPTH_TEST', 'VIEWPORT'] });

  guard.beforeUiPass();
  guard.afterUiPass();
  spyCalls.length = 0;

  guard.beforeUiPass();
  guard.afterUiPass();
  assert.deepEqual(countCallsByOp(spyCalls), {
    getParameter: 3,
    viewport: 2,
    disable: 4,
    enable: 2,
    blendFuncSeparate: 1,
    colorMask: 1,
    depthMask: 1,
    bindFramebuffer: 1,
  }, 'even unchanged state re-reads getParameter on capture and restores every captured entry');
});

test('guard mutation negative: external write matching UI state during pass is still overwritten by snapshot restore', () => {
  const { gl, spyCalls } = createSpyGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'VIEWPORT', 'DEPTH_WRITEMASK'] });
  const rawEnable = gl.enable;
  const rawViewport = gl.viewport;

  guard.beforeUiPass();
  rawEnable(C.BLEND);
  rawViewport(77, 88, 123, 456);
  spyCalls.length = 0;

  guard.afterUiPass();
  assert.deepEqual(spyCalls, [
    ['depthMask', false],
    ['viewport', 10, 20, 640, 480],
    ['disable', C.BLEND],
  ], 'restore must write snapshot values even though external state differs from UI state');
  assert.equal(gl.getParameter(C.BLEND), false);
  assert.deepEqual(gl.getParameter(C.VIEWPORT), [10, 20, 640, 480]);

  gl.disable(C.BLEND);
  spyCalls.length = 0;
  guard.afterUiPass([
    { name: 'BLEND', param: C.BLEND, value: false },
    { name: 'VIEWPORT', param: C.VIEWPORT, value: [1, 2, 3, 4] },
  ]);
  assert.deepEqual(spyCalls, [
    ['viewport', 1, 2, 3, 4],
    ['disable', C.BLEND],
  ], 'explicit snapshot values drive restore writes unconditionally');
});

test('guard hot-path contract: resolved descriptors are reused internally while returned snapshots stay isolated and frozen', () => {
  const gl = createMockGl();
  const seenParams = [];
  const baseGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = (param) => {
    seenParams.push(param);
    return baseGetParameter(param);
  };
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND_SRC_RGB', C.BLEND_SRC_RGB, 'VIEWPORT'] });
  const first = guard.beforeUiPass();
  guard.afterUiPass(first);
  const second = guard.beforeUiPass();
  guard.afterUiPass(second);

  assert.deepEqual(seenParams, [
    C.BLEND_SRC_RGB, C.VIEWPORT, C.BLEND_DST_RGB, C.BLEND_SRC_ALPHA, C.BLEND_DST_ALPHA,
    C.BLEND_SRC_RGB, C.VIEWPORT, C.BLEND_DST_RGB, C.BLEND_SRC_ALPHA, C.BLEND_DST_ALPHA,
  ], 'blend group expansion and dedupe produce identical live reads on every capture');
  assert.notEqual(first, second, 'each capture returns a fresh snapshot array');
  assert.notEqual(first[0], second[0], 'snapshot entries are not shared across captures');
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first[0]));
  assert.equal(guard.getStats().snapshotCaptures, 2);
  assert.equal(guard.getStats().restoreErrors, 0);
});

test('guard restore isolation: frozen snapshot with throwing index getter restores remaining entries and aggregates error', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });

  const clean = Object.freeze([
    Object.freeze({ name: 'VIEWPORT', param: C.VIEWPORT, value: [1, 2, 300, 200] }),
    Object.freeze({ name: 'BLEND', param: C.BLEND, value: false }),
  ]);
  guard.afterUiPass(clean);
  assert.deepEqual(gl.calls, [
    ['disable', C.BLEND],
    ['viewport', 1, 2, 300, 200],
  ], 'normal frozen snapshot restores cleanly in reverse order');
  assert.equal(guard.getStats().restoreErrors, 0);

  gl.calls.length = 0;
  const arr = [
    Object.freeze({ name: 'VIEWPORT', param: C.VIEWPORT, value: [1, 2, 3, 4] }),
    null,
    Object.freeze({ name: 'BLEND', param: C.BLEND, value: false }),
  ];
  Object.defineProperty(arr, 1, {
    get() { throw new Error('idx-boom'); },
    configurable: true,
  });
  Object.freeze(arr);

  assert.throws(
    () => guard.afterUiPass(arr),
    (err) => {
      assert.equal(err.name, 'GlStateRestoreError');
      assert.equal(err.code, 'GL_STATE_RESTORE_ERRORS');
      assert.equal(err.errors.length, 1);
      assert.equal(err.errors[0].name, 'SNAPSHOT_ENTRY');
      assert.equal(err.errors[0].error.message, 'idx-boom');
      return true;
    },
  );
  assert.equal(guard.getStats().restoreErrors, 1, 'stats.restoreErrors increments by 1 for the failed index');
  assert.deepEqual(gl.calls, [
    ['disable', C.BLEND],
    ['viewport', 1, 2, 3, 4],
  ], 'both BLEND and VIEWPORT entries are still restored in reverse order around the failed index');
  assert.equal(guard.getStats().activeDepth, 0);
});
