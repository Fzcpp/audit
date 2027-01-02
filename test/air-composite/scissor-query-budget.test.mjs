import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import {
  readTrackedScissorBox,
  readTrackedViewport,
  snapshotPipelineGLState,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';

// M901 scissor query budget coverage: the proxy scissor/viewport mode cache must
// keep serving confirmed applied quads across repeated reads and across bypass
// toggles that do not write scissor (an unrelated viewport/scissor mapping
// refresh used to invalidate the scissor cache because hits were keyed on the
// per-call mapping object identity), while every real write path (proxied
// scissor write, bypassed scissor write, FBO switch, microtask boundary)
// still re-reads so results stay exactly equal to the live native state.

function installBootProxy(env) {
  const gl = env.gl;
  const original = gl.viewport;
  const originalScissor = gl.scissor;
  const state = {
    original,
    originalScissor,
    gl,
    bypass: false,
    mapping: null,
    nativeW: 320,
    nativeH: 240,
    wrappedViewport: null,
    wrappedScissor: null,
  };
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
    state.mapping = { rect: [x, y, w, h] };
    return fn.call(this, x, y + 60, w, h);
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
    rawScissor: originalScissor,
    rawViewport: original,
    withBypass(fn) {
      const prev = state.bypass;
      state.bypass = true;
      try {
        return fn();
      } finally {
        state.bypass = prev;
      }
    },
  };
}

function instrument(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const counts = new Map();
  gl.getParameter = function countedGetParameter(pname) {
    counts.set(pname, (counts.get(pname) || 0) + 1);
    return originalGetParameter.apply(this, arguments);
  };
  return {
    scissor: () => counts.get(GL.SCISSOR_BOX) || 0,
    viewport: () => counts.get(GL.VIEWPORT) || 0,
    reset() {
      counts.clear();
    },
  };
}

function warmProxy(env, proxy, queries) {
  // Seed once and observe a bypass toggle so the bypassSeen-gated mode cache
  // arms, mirroring real boot frames (withViewportProxyBypassed per frame).
  proxy.withBypass(() => {
    readTrackedScissorBox(env.gl);
    readTrackedViewport(env.gl);
  });
  readTrackedScissorBox(env.gl);
  readTrackedViewport(env.gl);
  snapshotPipelineGLState(env.gl);
  queries.reset();
}

test('M901: steady proxy scissor reads match the live native quad and stay off the native query path', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  const queries = instrument(env);
  warmProxy(env, proxy, queries);

  for (let i = 0; i < 20; i += 1) {
    assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 200, 100], `steady scissor read ${i} equals live native box`);
    assert.equal(readTrackedScissorBox(env.gl)[1], env.state.scissorBox[1], `read matches native y ${i}`);
  }
  assert.equal(queries.scissor(), 0, 'steady proxy scissor reads issue zero SCISSOR_BOX queries');
});

test('M901: unrelated viewport write/restore (fresh mapping object) does not re-query SCISSOR_BOX', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  const queries = instrument(env);
  warmProxy(env, proxy, queries);

  // Viewport churn refreshes the proxy mapping object on every mapped call;
  // the applied scissor box itself never moved, so it must stay cached.
  proxy.withBypass(() => {
    env.gl.viewport(0, 0, 160, 120);
    assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 200, 100], 'scissor unchanged after viewport write');
    env.gl.viewport(0, 0, 320, 240);
    assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 200, 100], 'scissor unchanged after viewport restore');
  });
  assert.equal(queries.scissor(), 0, 'viewport mapping refresh issues zero SCISSOR_BOX queries');
  assert.deepEqual(snapshotTrackedGLState(env.gl).scissorBox, [0, 60, 200, 100]);
});

test('M901: microtask boundaries and raw bypass writes still re-query and match the native baseline', async () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  const queries = instrument(env);
  warmProxy(env, proxy, queries);

  // Steady same-tick reads are cache hits.
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 200, 100]);
  }
  assert.equal(queries.scissor(), 0, 'same-tick steady reads are query-free');

  // A new microtask tick drops the memo: next read must match the native state.
  await Promise.resolve();
  const afterTick = readTrackedScissorBox(env.gl);
  assert.deepEqual(afterTick, Array.from(env.state.scissorBox), 'cross-tick read equals native baseline');
  assert.equal(queries.scissor(), 1, 'microtask boundary re-queries SCISSOR_BOX once');

  // Raw underlying write (simulating a write straight to native GL bypassing the
  // proxy/trap) followed by a tick must be observed exactly.
  proxy.state.originalScissor.call(env.gl, 7, 8, 90, 40);
  await Promise.resolve();
  // Same-tick read right after a raw write is explicitly out of contract (the
  // synthetic raw method reference is untracked); the next tick must match.
  assert.deepEqual(readTrackedScissorBox(env.gl), [7, 8, 90, 40], 'raw bypass write observed on next tick');
  assert.deepEqual(readTrackedScissorBox(env.gl), Array.from(env.state.scissorBox), 'read equals native baseline after raw write');
});

test('M901: proxied scissor write and FBO switch invalidate and return the exact applied quad', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  const queries = instrument(env);
  warmProxy(env, proxy, queries);

  env.gl.scissor(5, 6, 70, 40);
  assert.deepEqual(readTrackedScissorBox(env.gl), [5, 66, 70, 40], 'proxied scissor write is exact in the same tick');
  assert.deepEqual(readTrackedScissorBox(env.gl), Array.from(env.state.scissorBox), 'matches native baseline');

  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.scissor(3, 4, 50, 60);
  assert.deepEqual(readTrackedScissorBox(env.gl), [3, 4, 50, 60], 'FBO switch passthrough scissor is exact');
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  env.gl.scissor(1, 2, 30, 20);
  assert.deepEqual(readTrackedScissorBox(env.gl), [1, 62, 30, 20], 'default FBO re-maps scissor exactly');
  assert.deepEqual(env.errors, []);
});

test('M901 r1: raw bypass write followed by a mapping-refreshing proxy write must not return a stale cached quad', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  const queries = instrument(env);
  warmProxy(env, proxy, queries);

  // Reviewer repro: raw underlying scissor write (bypasses the property trap),
  // immediately followed by a mapped gl.viewport that rebuilds state.mapping.
  proxy.rawScissor.call(env.gl, 7, 8, 90, 40);
  env.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(readTrackedScissorBox(env.gl), [7, 8, 90, 40], 'raw scissor write is observed after mapping refresh');
  assert.deepEqual(snapshotPipelineGLState(env.gl).scissorBox, [7, 8, 90, 40], 'snapshot scissorBox matches raw write');

  // Symmetric viewport path: raw viewport write then a mapped gl.scissor that
  // rebuilds state.mapping.
  proxy.rawViewport.call(env.gl, 9, 10, 120, 90);
  env.gl.scissor(1, 1, 50, 50);
  assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [9, 10, 120, 90], 'raw viewport write is observed after mapping refresh');
  assert.deepEqual(env.errors, []);
});

test('M901 r1: equal-valued fresh mapping objects keep the same-tick cache hit (value compare, not identity)', async () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env);
  env.gl.scissor(0, 0, 200, 100);
  const queries = instrument(env);
  // Warm with a mapped call so the stored slot carries a real mapping snapshot.
  env.gl.viewport(0, 0, 320, 240);
  warmProxy(env, proxy, queries);
  readTrackedScissorBox(env.gl);
  queries.reset();

  // Same-argument mapped viewport call rebuilds state.mapping as a fresh object
  // with identical field values (boot refreshLetterboxMapping shape). The
  // scissor slot must still match by value within the same tick.
  env.gl.viewport(0, 0, 320, 240);
  assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 200, 100], 'scissor cached value survives equal-valued mapping object');
  assert.equal(queries.scissor(), 0, 'no SCISSOR_BOX re-query for an equal-valued fresh mapping object');

  // Next microtask tick expires the same-tick memo: re-read must equal native.
  await Promise.resolve();
  assert.deepEqual(readTrackedScissorBox(env.gl), Array.from(env.state.scissorBox), 'cross-tick read equals native baseline');
});
