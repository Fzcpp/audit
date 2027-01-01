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
