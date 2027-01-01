import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import {
  readTrackedViewport,
  snapshotPipelineGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';

// M468 regression coverage: with air-web-boot's M990 letterbox viewport/scissor
// proxy pre-installed, readTrackedViewport must not re-query VIEWPORT via
// getParameter on every read. The tracker leaves the proxy wrapper object in
// place (dispose identity + gl-state-tracking contract), so proxied reads are
// memoised per microtask tick, re-queried early when the proxy's observable
// `mapping` identity changes, and invalidated synchronously by wrapped
// framebuffer-binding mutators. Steady reads must not grow linearly with read
// count, and viewport changes through the proxy must be reflected exactly.

function instrumentQueries(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const counts = new Map();
  gl.getParameter = function countedGetParameter(pname) {
    counts.set(pname, (counts.get(pname) || 0) + 1);
    return originalGetParameter.apply(this, arguments);
  };
  return {
    viewport: () => counts.get(GL.VIEWPORT) || 0,
    scissor: () => counts.get(GL.SCISSOR_BOX) || 0,
    total: () => {
      let sum = 0;
      for (const value of counts.values()) sum += value;
      return sum;
    },
  };
}

// Mirrors boot.mjs installGlViewportProxy: un-bypassed default-framebuffer
// viewport()/scissor() calls are mapped into the letterbox native rect, with
// the same marker properties and identity-guarded dispose. `observable` models
// boot's refreshLetterboxMapping, which assigns a fresh `mapping` object on
// every mapped call; plain proxies omit it.
function installLetterboxProxy(env, mapping, { observable = true } = {}) {
  const gl = env.gl;
  const original = gl.viewport;
  const originalScissor = gl.scissor;
  const state = {
    original,
    originalScissor,
    gl,
    bypass: false,
    wrappedViewport: null,
    wrappedScissor: null,
  };
  if (observable) {
    state.mapping = null;
    state.nativeW = 320;
    state.nativeH = 240;
  }
  const shouldMap = () => {
    if (state.bypass) return false;
    let boundFbo;
    try {
      boundFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    } catch {
      boundFbo = null;
    }
    return boundFbo === null || boundFbo === undefined;
  };
  const apply = (fn) => function proxied(x, y, w, h) {
    if (!shouldMap()) return fn.call(this, x, y, w, h);
    if (observable) state.mapping = { rect: [x, y, w, h] };
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return fn.call(this, nx, ny, nw, nh);
  };
  const wrappedViewport = apply(original);
  const wrappedScissor = apply(originalScissor);
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  state.wrappedViewport = wrappedViewport;
  state.wrappedScissor = wrappedScissor;
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(gl, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  return {
    state,
    restore() {
      gl.viewport = original;
      gl.scissor = originalScissor;
      delete gl.__airViewportProxyState;
      delete gl.__airScissorProxyState;
    },
  };
}

const LETTERBOX = (x, y, w, h) => [x, y + 60, w, h];

test('gl-state-tracker: proxied readTrackedViewport steady reads issue zero getParameter', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  const proxy = installLetterboxProxy(env, LETTERBOX);
  const queries = instrumentQueries(env);

  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240], 'seed reports applied native rect');
  const before = queries.viewport();
  for (let i = 0; i < 25; i += 1) {
    assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240], `steady read ${i}`);
  }
  assert.equal(queries.viewport() - before, 0, '25 same-tick reads issue zero VIEWPORT queries');

  // Negative control: a viewport write through the proxy must be visible
  // immediately, never a stale cached rect.
  env.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(env.state.viewport, [0, 60, 160, 120], 'proxy mapped the write');
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 160, 120], 'read reflects the proxied write in the same tick');

  const beforeSteady = queries.viewport();
  for (let i = 0; i < 25; i += 1) {
    assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 160, 120]);
  }
  assert.equal(queries.viewport() - beforeSteady, 0, 'post-write steady reads are query-free');

  // Scissor twin: snapshots still report the applied mapped rects.
  env.gl.scissor(0, 0, 100, 50);
  assert.deepEqual(env.state.scissorBox, [0, 60, 100, 50]);
  const snap = snapshotPipelineGLState(env.gl);
  assert.deepEqual(snap.viewport, [0, 60, 160, 120], 'snapshot viewport matches tracked viewport');
  assert.deepEqual(snap.scissorBox, [0, 60, 100, 50], 'snapshot scissor matches applied mapped box');
  assert.equal(env.gl.viewport, proxy.state.wrappedViewport, 'proxy wrapper left installed');
  assert.equal(env.gl.scissor.__airScissorProxyState, proxy.state, 'proxy dispose marker intact');
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: proxied readTrackedViewport re-queries at most once per microtask tick, not per read', async () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  installLetterboxProxy(env, LETTERBOX);
  const queries = instrumentQueries(env);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);

  const before = queries.viewport();
  let reads = 0;
  for (let tick = 0; tick < 8; tick += 1) {
    await Promise.resolve();
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);
      reads += 1;
    }
  }
  const delta = queries.viewport() - before;
  assert.equal(reads, 80);
  assert.ok(delta <= 8, `VIEWPORT queries bounded to one per tick (${delta} for ${reads} reads)`);
  assert.ok(delta < reads, 'queries do not grow linearly with read count');
});

test('gl-state-tracker: proxied readTrackedViewport sees framebuffer switches and non-observable proxy writes', async () => {
  // Observable proxy: binding a framebuffer flips the proxy's mapping decision
  // and invalidates the memo synchronously within the same tick.
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  installLetterboxProxy(env, LETTERBOX);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);

  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.viewport(1, 2, 80, 60);
  assert.deepEqual(env.state.viewport, [1, 2, 80, 60], 'non-default framebuffer bypasses the letterbox mapping');
  assert.deepEqual(readTrackedViewport(env.gl), [1, 2, 80, 60], 'read after FBO switch is exact in the same tick');

  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  env.gl.viewport(0, 0, 200, 100);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 200, 100], 'returning to the default framebuffer re-maps exactly');

  // Non-observable proxy (no `mapping` field): the tick memo bounds staleness
  // to the current microtask and picks up proxy writes at the tick boundary.
  const plainEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  plainEnv.gl.viewport(0, 60, 320, 240);
  installLetterboxProxy(plainEnv, LETTERBOX, { observable: false });
  assert.deepEqual(readTrackedViewport(plainEnv.gl), [0, 60, 320, 240]);
  plainEnv.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(plainEnv.state.viewport, [0, 60, 160, 120]);
  await Promise.resolve();
  assert.deepEqual(readTrackedViewport(plainEnv.gl), [0, 60, 160, 120], 'non-observable proxy write visible at next tick');

  // Binding mutators still invalidate synchronously for non-observable proxies.
  const plainFb = plainEnv.createFramebuffer();
  plainEnv.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, plainFb);
  plainEnv.gl.viewport(3, 4, 50, 40);
  assert.deepEqual(readTrackedViewport(plainEnv.gl), [3, 4, 50, 40], 'same-tick read after FBO switch is exact');
  assert.deepEqual(env.errors, []);
  assert.deepEqual(plainEnv.errors, []);
});

test('gl-state-tracker: after proxy dispose the raw methods are adopted and reads stay query-free', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  const proxy = installLetterboxProxy(env, LETTERBOX);
  const queries = instrumentQueries(env);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);

  proxy.restore();
  env.gl.viewport(7, 8, 300, 200);
  const beforeAdopt = queries.viewport();
  assert.deepEqual(readTrackedViewport(env.gl), [7, 8, 300, 200], 'adoption reads the live viewport once');
  assert.equal(queries.viewport() - beforeAdopt, 1, 'adoption costs exactly one VIEWPORT query');

  const beforeSteady = queries.viewport();
  for (let i = 0; i < 20; i += 1) {
    assert.deepEqual(readTrackedViewport(env.gl), [7, 8, 300, 200]);
  }
  assert.equal(queries.viewport() - beforeSteady, 0, 'raw methods are wrapped and steady reads are query-free');
  assert.deepEqual(env.errors, []);
});
