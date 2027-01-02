import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import {
  readTrackedScissorBox,
  readTrackedViewport,
  snapshotLayerCompositorGLState,
  snapshotPipelineGLState,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';

// M886 GLTRACKERSYNCOPT regression coverage. With air-web-boot's letterbox
// viewport/scissor proxy installed, refreshProxiedTransform used to poll
// getParameter(VIEWPORT/SCISSOR_BOX) on every snapshot for both proxied fields;
// M839 only gated VIEWPORT behind the bypassSeen mode cache + observable
// signature + same-tick memo. The scissor field now mirrors the same
// bypassSeen-gated path, so real boot frames (which toggle `bypass` every
// frame via withViewportProxyBypassed/Unbypassed) do zero steady-state
// getParameter queries for both fields. A proxy whose `bypass` never toggles
// keeps per-snapshot queries (anti-bypass guard pinned by
// gl-state-tracker-alloc.test.mjs and proxy-viewport-cache-opt.test.mjs).

function installBootProxy(env, { mode = 'letterbox' } = {}) {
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
    if (mode === 'identity') {
      state.mapping = null;
      return fn.call(this, x, y, w, h);
    }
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
    withBypass(fn) {
      const prev = state.bypass;
      state.bypass = true;
      try { return fn(); } finally { state.bypass = prev; }
    },
    restore() {
      gl.viewport = original;
      gl.scissor = originalScissor;
      delete gl.__airViewportProxyState;
      delete gl.__airScissorProxyState;
    },
  };
}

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

test('M886: bypassSeen-gated proxied snapshots issue zero steady VIEWPORT/SCISSOR_BOX queries after warmup', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  env.gl.scissor(0, 60, 100, 50);
  const proxy = installBootProxy(env);
  const queries = instrumentQueries(env);

  // Seed once and arm the bypassSeen observation with one bypassed read.
  assert.deepEqual(snapshotTrackedGLState(env.gl).viewport, [0, 60, 320, 240]);
  assert.deepEqual(snapshotTrackedGLState(env.gl).scissorBox, [0, 60, 100, 50]);
  proxy.withBypass(() => {
    readTrackedViewport(env.gl);
    readTrackedScissorBox(env.gl);
  });

  // Steady frames: real boot toggles bypass every frame; both mapped fields
  // must come from the bypassSeen signature cache rather than getParameter.
  const beforeVp = queries.viewport();
  const beforeSc = queries.scissor();
  let reads = 0;
  for (let frame = 0; frame < 30; frame += 1) {
    proxy.withBypass(() => {
      assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240], `frame ${frame} viewport`);
      assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 100, 50], `frame ${frame} scissor`);
      assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 320, 240]);
      assert.deepEqual(snapshotPipelineGLState(env.gl).scissorBox, [0, 60, 100, 50]);
      reads += 4;
    });
    assert.deepEqual(snapshotTrackedGLState(env.gl).viewport, [0, 60, 320, 240]);
    assert.deepEqual(snapshotTrackedGLState(env.gl).scissorBox, [0, 60, 100, 50]);
    assert.deepEqual(snapshotLayerCompositorGLState(env.gl).viewport, [0, 60, 320, 240]);
    assert.deepEqual(snapshotLayerCompositorGLState(env.gl).scissorBox, [0, 60, 100, 50]);
    reads += 4;
  }
  assert.equal(reads, 240, '240 proxied reads/snapshots ran');
  assert.equal(queries.viewport() - beforeVp, 0, 'steady proxied VIEWPORT queries are zero after warmup');
  assert.equal(queries.scissor() - beforeSc, 0, 'steady proxied SCISSOR_BOX queries are zero after warmup');
  assert.deepEqual(env.errors, []);
});

test('M886: proxied scissor write through the proxy/trap invalidates the cache immediately', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  env.gl.scissor(0, 60, 100, 50);
  const proxy = installBootProxy(env);
  const queries = instrumentQueries(env);

  snapshotPipelineGLState(env.gl);
  proxy.withBypass(() => {
    readTrackedViewport(env.gl);
    readTrackedScissorBox(env.gl);
  });

  // Wrapped property-proxy write (un-bypassed, mapped): trap invalidates the memo.
  env.gl.scissor(0, 0, 200, 100);
  assert.deepEqual(env.state.scissorBox, [0, 60, 200, 100], 'proxy mapped the scissor write');
  assert.deepEqual(readTrackedScissorBox(env.gl), [0, 60, 200, 100], 'same-tick read after proxied scissor write is exact');
  assert.deepEqual(snapshotTrackedGLState(env.gl).scissorBox, [0, 60, 200, 100]);
  assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 320, 240], 'viewport unaffected by scissor write');

  // Bypassed scissor write: args land verbatim.
  proxy.withBypass(() => {
    env.gl.scissor(5, 6, 70, 40);
    assert.deepEqual(readTrackedScissorBox(env.gl), [5, 6, 70, 40], 'same-tick read after bypassed scissor write is exact');
    assert.deepEqual(snapshotTrackedGLState(env.gl).scissorBox, [5, 6, 70, 40]);
  });

  // Steady reads after the writes are query-free again.
  const before = queries.scissor();
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(snapshotTrackedGLState(env.gl).scissorBox, [5, 6, 70, 40]);
  }
  assert.equal(queries.scissor() - before, 0, 'post-write steady scissor snapshots are query-free');
  assert.equal(env.gl.scissor, proxy.state.wrappedScissor, 'proxy wrapper identity preserved');
  assert.equal(env.gl.scissor.__airScissorProxyState, proxy.state, 'proxy dispose marker preserved');
  assert.deepEqual(env.errors, []);
});

test('M886: untoggled/non-observable proxy keeps per-snapshot SCISSOR_BOX queries and never returns stale values', async () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  env.gl.scissor(0, 60, 100, 50);
  installBootProxy(env);
  const queries = instrumentQueries(env);

  const snap = snapshotTrackedGLState(env.gl);
  assert.deepEqual(snap.scissorBox, [0, 60, 100, 50]);

  // bypass never toggles here: both fields retain the anti-bypass per-snapshot read.
  const beforeVp = queries.viewport();
  const beforeSc = queries.scissor();
  for (let i = 0; i < 4; i += 1) {
    const s = snapshotTrackedGLState(env.gl);
    assert.deepEqual(s.viewport, [0, 60, 320, 240]);
    assert.deepEqual(s.scissorBox, [0, 60, 100, 50]);
  }
  assert.equal(queries.viewport() - beforeVp, 4, 'untoggled proxy still re-queries VIEWPORT per snapshot');
  assert.equal(queries.scissor() - beforeSc, 4, 'untoggled proxy still re-queries SCISSOR_BOX per snapshot');

  // External driver write (bypassing proxy wrappers) is observed on the next snapshot.
  env.state.scissorBox = [7, 8, 90, 40];
  env.state.viewport = [42, 43, 444, 333];
  const afterExternal = snapshotTrackedGLState(env.gl);
  assert.deepEqual(afterExternal.scissorBox, [7, 8, 90, 40], 'external raw scissor write is visible');
  assert.deepEqual(afterExternal.viewport, [42, 43, 444, 333], 'external raw viewport write is visible');

  // Arm bypassSeen: toggling `bypass` on the installed proxy state is what
  // boot's withViewportProxyBypassed/Unbypassed does every frame.
  const proxyState = env.gl.__airViewportProxyState;
  assert.ok(proxyState && typeof proxyState === 'object');
  proxyState.bypass = true;
  try {
    readTrackedScissorBox(env.gl);
  } finally {
    proxyState.bypass = false;
  }
  // The tick memo expires on the next microtask: the first snapshot after it
  // re-reads both fields once and re-seeds the bypassSeen mode cache.
  await Promise.resolve();
  const beforeReSeed = queries.scissor();
  const reSeeded = snapshotTrackedGLState(env.gl);
  assert.deepEqual(reSeeded.scissorBox, [7, 8, 90, 40]);
  assert.deepEqual(reSeeded.viewport, [42, 43, 444, 333]);
  assert.equal(queries.scissor() - beforeReSeed, 1, 'expired tick memo re-reads SCISSOR_BOX once');
  const beforeSteady = queries.scissor();
  const beforeSteadyVp = queries.viewport();
  for (let i = 0; i < 8; i += 1) {
    const s = snapshotTrackedGLState(env.gl);
    assert.deepEqual(s.scissorBox, [7, 8, 90, 40]);
    assert.deepEqual(s.viewport, [42, 43, 444, 333]);
  }
  assert.equal(queries.scissor() - beforeSteady, 0, 'same-tick steady scissor snapshots after re-seed are query-free');
  assert.equal(queries.viewport() - beforeSteadyVp, 0, 'same-tick steady viewport snapshots after re-seed are query-free');
  assert.deepEqual(env.errors, []);
});

test('M886: 1000 tracked mutator writes followed by snapshots issue zero extra getParameter and exact raw method counts', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  const queries = instrumentQueries(env);

  let rawViewportCalls = 0;
  let rawClearColorCalls = 0;
  const rawViewport = gl.viewport;
  const rawClearColor = gl.clearColor;
  gl.viewport = function countedViewport() {
    rawViewportCalls += 1;
    return rawViewport.apply(this, arguments);
  };
  gl.clearColor = function countedClearColor() {
    rawClearColorCalls += 1;
    return rawClearColor.apply(this, arguments);
  };

  snapshotTrackedGLState(gl);
  const beforeGetParam = queries.total();
  const beforeVp = rawViewportCalls;
  const beforeCc = rawClearColorCalls;

  const N = 1000;
  for (let i = 0; i < N; i += 1) {
    gl.viewport(0, i % 5, 320, 240);
    gl.clearColor(0.25, 0.5, 0.75, 1);
    snapshotTrackedGLState(gl);
  }
  assert.equal(rawViewportCalls - beforeVp, N, 'wrapped viewport forwards exactly 1 raw GL call per invocation');
  assert.equal(rawClearColorCalls - beforeCc, N, 'wrapped clearColor forwards exactly 1 raw GL call per invocation');
  assert.equal(queries.total() - beforeGetParam, 0, '1000 interleaved mutator+snapshot cycles issue ZERO getParameter calls');
  assert.deepEqual(gl.viewport ? snapshotTrackedGLState(gl).viewport : null, [0, (N - 1) % 5, 320, 240]);
  assert.deepEqual(env.errors, []);
});
