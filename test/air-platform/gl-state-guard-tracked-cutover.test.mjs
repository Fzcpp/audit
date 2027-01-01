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

// M451: gl-state-guard and texture-presenter used to poll getParameter on every
// snapshot / quad-instance build. The tracked cache seeds once per context and
// follows the GL mutators; these rows pin both the query-count drop in steady
// state and the correctness fallbacks when the cache cannot vouch for GL state.

function countGetParameter(gl) {
  return gl.calls.filter((c) => c[0] === 'getParameter').length;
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

test('guard: steady-state UI passes stop polling getParameter after the seed', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl });

  guard.beforeUiPass();
  assert.equal(countGetParameter(gl), SNAPSHOT_PARAMS.length, 'first capture seeds every param once');
  guard.afterUiPass();
  const afterSeed = countGetParameter(gl);

  for (let i = 0; i < 5; i += 1) {
    guard.beforeUiPass();
    guard.afterUiPass();
  }
  assert.equal(countGetParameter(gl), afterSeed, 'later captures issue zero getParameter calls');
  assert.equal(guard.getStats().snapshotCaptures, 6);
  assert.equal(guard.getStats().restoreErrors, 0);
});

test('guard: cached snapshots still restore every field correctly, including state changed between frames', () => {
  const gl = createMockGl();
  seedCustom3dState(gl);
  const guard = createGlStateGuard({ gl });

  for (let frame = 0; frame < 3; frame += 1) {
    const before = new Map(SNAPSHOT_PARAMS.map((name) => [name, gl.getParameter(C[name])]));
    const mark = gl.calls.length;
    guard.runUiPass((g) => {
      assert.equal(g.getParameter(C.BLEND), true);
      assert.equal(g.getParameter(C.DEPTH_TEST), false);
      assert.deepEqual(g.getParameter(C.VIEWPORT), [0, 0, 1280, 720]);
    });
    for (const name of SNAPSHOT_PARAMS) {
      const expected = before.get(name);
      const actual = gl.getParameter(C[name]);
      if (Array.isArray(expected)) assert.deepEqual(actual, expected, `${name} restored on frame ${frame}`);
      else assert.equal(actual, expected, `${name} restored on frame ${frame}`);
    }
    // External writer between frames: the tracked cache must observe the mutator.
    gl.enable(C.BLEND);
    gl.disable(C.DEPTH_TEST);
    gl.colorMask(false, true, false, true);
    gl.blendFuncSeparate(C.ONE, C.ONE, C.ONE, C.ONE);
    gl.bindFramebuffer(C.FRAMEBUFFER, { id: `fbo-${frame}` });
    gl.viewport(frame + 1, frame + 2, 300 + frame, 200 + frame);
    assert.ok(gl.calls.length > mark);
  }

  const finalBefore = new Map(SNAPSHOT_PARAMS.map((name) => [name, gl.getParameter(C[name])]));
  guard.runUiPass(() => {});
  for (const name of SNAPSHOT_PARAMS) {
    const expected = finalBefore.get(name);
    const actual = gl.getParameter(C[name]);
    if (Array.isArray(expected)) assert.deepEqual(actual, expected, `${name} restored after external writes`);
    else assert.equal(actual, expected, `${name} restored after external writes`);
  }
});

test('guard: snapshot values are detached copies and cannot be poisoned across captures', () => {
  const gl = createMockGl();
  gl.state.set(C.VIEWPORT, [7, 8, 640, 480]);
  const guard = createGlStateGuard({ gl });
  const first = guard.beforeUiPass();
  const vp = first.find((e) => e.name === 'VIEWPORT');
  assert.throws(() => {
    vp.value[0] = 999;
  }, TypeError);
  guard.afterUiPass();
  const second = guard.beforeUiPass();
  assert.deepEqual(second.find((e) => e.name === 'VIEWPORT').value, [7, 8, 640, 480]);
  guard.afterUiPass();
});

test('guard: external raw state change bypassing the cached mutators falls back to live getParameter', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'VIEWPORT'] });
  guard.beforeUiPass();
  guard.afterUiPass();

  // Simulate an external writer that replaced a GL mutator after the seed.
  const originalDisable = gl.disable.bind(gl);
  gl.disable = (cap) => originalDisable(cap);
  guard.beforeUiPass();
  guard.afterUiPass();
  // The replaced mutator must not leave the guard restoring stale state.
  gl.state.set(C.BLEND, true);
  gl.disable = (cap) => originalDisable(cap);
  const saved = guard.beforeUiPass();
  guard.afterUiPass(saved);
  assert.equal(gl.getParameter(C.BLEND), true, 'live BLEND state restored');
});

test('guard: frozen gl object still works through the legacy getParameter path', () => {
  const gl = Object.freeze(createMockGl());
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND', 'VIEWPORT'] });
  assert.doesNotThrow(() => guard.beforeUiPass());
  guard.afterUiPass();
  assert.equal(guard.getStats().restoreErrors, 0);
});

test('presenter: steady-state buildQuadInstance stops polling VIEWPORT', () => {
  const gl = createPresenterGl();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(32, 32), { frameId: 1 });

  const countViewport = () => gl.callsTo('getParameter').filter((c) => c.args[0] === PGL.VIEWPORT).length;
  const before = countViewport();
  const first = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(first.slice(0, 4)), [0, 0, 800, 600], 'default rect uses the GL viewport size');
  const afterFirst = countViewport();
  assert.equal(afterFirst - before, 1, 'first VIEWPORT read seeds the cache once');

  for (let i = 0; i < 5; i += 1) presenter.buildQuadInstance({});
  assert.equal(countViewport(), afterFirst, 'later buildQuadInstance calls issue zero VIEWPORT getParameter calls');
});

test('presenter: tracked VIEWPORT follows viewport() writes and copies the value', () => {
  const gl = createPresenterGl();
  const presenter = createCanvasTexturePresenter({ gl });

  gl.viewport(11, 22, 333, 444);
  const b = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(b.slice(0, 4)), [0, 0, 333, 444], 'default rect uses the tracked viewport size');

  gl.viewport(5, 6, 100, 200);
  const c = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(c.slice(0, 4)), [0, 0, 100, 200]);
  assert.equal(gl.callsTo('getParameter').filter((x) => x.args[0] === PGL.VIEWPORT).length, 1);
});

test('presenter: a replaced viewport mutator or transform proxy falls back to live getParameter', () => {
  const gl = createPresenterGl();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.buildQuadInstance({});
  const countViewport = () => gl.callsTo('getParameter').filter((x) => x.args[0] === PGL.VIEWPORT).length;
  assert.equal(countViewport(), 1);

  // Proxy-installed viewport (letterbox): wrapping is skipped and applied
  // state is read live on every call.
  const rawViewport = gl.viewport;
  const proxyState = { wrapped: null };
  const proxy = function letterboxViewport(x, y, w, h) {
    return rawViewport.call(gl, x, y, Math.round(w * 0.5), Math.round(h * 0.5));
  };
  Object.defineProperty(proxy, '__airViewportProxyState', { value: proxyState, configurable: true });
  gl.viewport = proxy;

  gl.viewport(0, 0, 800, 600);
  const p1 = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(p1.slice(0, 4)), [0, 0, 400, 300]);
  gl.viewport(0, 0, 640, 360);
  const p2 = presenter.buildQuadInstance({});
  assert.deepEqual(Array.from(p2.slice(0, 4)), [0, 0, 320, 180]);
  assert.equal(gl.viewport, proxy, 'transform proxy is never wrapped (its dispose marker stays intact)');
  assert.equal(countViewport(), 3, 'proxy-installed viewport reads live per call');
});
