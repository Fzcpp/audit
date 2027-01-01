import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import {
  readTrackedViewport,
  snapshotTrackedGLState,
  snapshotPipelineGLState,
  snapshotLayerCompositorGLState,
  isFullyTrackedContext,
  readCachedTrackedParameter,
} from '../../src/air-composite/gl-state-tracker.mjs';

// M839 PROXYVIEWOPT regression coverage. With air-web-boot's letterbox viewport
// proxy installed, every beginFrame / drawPlan segment / external-GL restore
// toggles the proxy's `bypass` flag (withViewportProxyBypassed). Toggling
// `bypass` only changes how FUTURE gl.viewport calls are mapped; it never
// writes the applied native viewport. refreshProxiedTransform must therefore
// stop polling raw getParameter(VIEWPORT) once per snapshot on every bypass
// transition, while any real write path (proxied call, bypassed call, external
// method call, FBO binding switch, signature change, or a new microtask tick)
// must still invalidate and re-read exactly.

function installBootProxy(env, { mode = 'letterbox', observable = true } = {}) {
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
    if (observable && mode === 'letterbox') state.mapping = { rect: [x, y, w, h] };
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
    withUnbypassed(fn) {
      const prev = state.bypass;
      state.bypass = false;
      try { return fn(); } finally { state.bypass = prev; }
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
    getParameterFn: () => gl.getParameter,
    originalGetParameter,
  };
}

test('M839: bypass toggles without viewport writes stop polling VIEWPORT vs an untoggled control proxy', () => {
  // Control: identical proxy that never toggles `bypass` keeps the legacy
  // per-snapshot query contract (this is also what pins the pre-M839 count).
  const controlEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  controlEnv.gl.viewport(0, 60, 320, 240);
  installBootProxy(controlEnv, { mode: 'letterbox' });
  const controlQueries = instrumentQueries(controlEnv);
  assert.deepEqual(readTrackedViewport(controlEnv.gl), [0, 60, 320, 240]);
  const controlBefore = controlQueries.viewport();
  for (let frame = 0; frame < 50; frame += 1) {
    for (let i = 0; i < 6; i += 1) {
      snapshotPipelineGLState(controlEnv.gl);
      readTrackedViewport(controlEnv.gl);
    }
  }
  const controlDelta = controlQueries.viewport() - controlBefore;
  assert.equal(controlDelta, 300, 'untoggled control proxy still re-queries VIEWPORT every snapshot (pre-M839 behavior)');

  // Managed: the same 50 x 6 = 300 bypass cycle toggles issue zero steady-state
  // VIEWPORT queries once the toggling is observed.
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  const proxy = installBootProxy(env, { mode: 'letterbox' });
  const queries = instrumentQueries(env);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);
  assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 320, 240]);
  // Warmup: the first observed bypass toggle arms the per-signature mode cache
  // and costs at most one query to seed it.
  const beforeWarm = queries.viewport();
  proxy.withBypass(() => {
    assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);
  });
  assert.ok(queries.viewport() - beforeWarm <= 1, 'arming the bypass mode cache costs at most one VIEWPORT query');
  const before = queries.viewport();
  let reads = 0;
  for (let frame = 0; frame < 50; frame += 1) {
    for (let i = 0; i < 6; i += 1) {
      proxy.withBypass(() => {
        assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);
        assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 320, 240]);
        reads += 2;
      });
      assert.deepEqual(snapshotTrackedGLState(env.gl).viewport, [0, 60, 320, 240]);
      assert.deepEqual(snapshotLayerCompositorGLState(env.gl).viewport, [0, 60, 320, 240]);
      reads += 2;
    }
  }
  const delta = queries.viewport() - before;
  assert.equal(reads, 1200, '1200 reads/snapshots across 300 bypass cycles ran');
  assert.deepEqual(env.state.viewport, [0, 60, 320, 240], 'mock native viewport is unchanged');
  assert.equal(delta, 0, `steady sync bypass toggles are fully query-free (control proxy: ${controlDelta} queries)`);
  assert.deepEqual(env.errors, []);
  assert.deepEqual(controlEnv.errors, []);
});

test('M839: bypassed viewport writes invalidate and are read back exactly', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  const proxy = installBootProxy(env, { mode: 'letterbox' });
  const queries = instrumentQueries(env);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);
  // Warm the bypass toggling observation.
  const beforeWarm = queries.viewport();
  for (let i = 0; i < 3; i += 1) {
    proxy.withBypass(() => readTrackedViewport(env.gl));
    snapshotPipelineGLState(env.gl);
  }
  assert.ok(queries.viewport() - beforeWarm <= 4, 'warmup after bypass toggles stays bounded');

  // Bypassed write passes args through verbatim: the very next same-tick read
  // must see the bypassed rect.
  proxy.withBypass(() => {
    env.gl.viewport(5, 5, 100, 100);
    assert.deepEqual(env.state.viewport, [5, 5, 100, 100], 'bypassed write lands verbatim');
    assert.deepEqual(readTrackedViewport(env.gl), [5, 5, 100, 100], 'same-tick read after bypassed write is exact');
    assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [5, 5, 100, 100], 'snapshot after bypassed write is exact');
  });
  // Un-bypassed proxied write maps through the letterbox proxy; exact again.
  env.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(env.state.viewport, [0, 60, 160, 120]);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 160, 120], 'mapped proxied write is visible immediately');
  assert.deepEqual(snapshotTrackedGLState(env.gl).viewport, [0, 60, 160, 120]);
  // Steady reads after the write hit the cache again.
  const afterWrite = queries.viewport();
  for (let i = 0; i < 20; i += 1) {
    assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 160, 120]);
  }
  assert.equal(queries.viewport() - afterWrite, 0, 'post-write steady snapshots are query-free');
  assert.equal(env.gl.viewport, proxy.state.wrappedViewport, 'proxy wrapper identity preserved');
  assert.equal(env.gl.viewport.__airViewportProxyState, proxy.state, 'proxy dispose marker preserved');
  assert.deepEqual(env.errors, []);
});

test('M839: external viewport writes, FBO switches and microtask boundaries still invalidate', async () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  const proxy = installBootProxy(env, { mode: 'letterbox' });
  const queries = instrumentQueries(env);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);
  proxy.withBypass(() => readTrackedViewport(env.gl));
  snapshotPipelineGLState(env.gl);

  // 1) External direct call through the proxied method after toggling: must
  // never return a stale cached rect.
  env.gl.viewport(0, 0, 800, 600);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 800, 600], 'external mapped write is visible immediately');
  assert.deepEqual(snapshotTrackedGLState(env.gl).viewport, [0, 60, 800, 600]);
  assert.equal(env.state.viewport[3], 600);

  // 2) Framebuffer switch flips the mapping rule (non-default FBO bypasses the
  // letterbox mapping): exact passthrough value is read back.
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.viewport(1, 2, 80, 60);
  assert.deepEqual(env.state.viewport, [1, 2, 80, 60]);
  assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [1, 2, 80, 60], 'FBO switch invalidates and returns passthrough rect');
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  env.gl.viewport(0, 0, 200, 100);
  assert.deepEqual(snapshotTrackedGLState(env.gl).viewport, [0, 60, 200, 100], 'default FBO re-maps exactly');

  // 3) Signature change (native size) invalidates even with an unchanged bypass.
  proxy.withBypass(() => {
    proxy.state.nativeW = 640;
    proxy.state.nativeH = 480;
    assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 200, 100]);
    proxy.state.nativeW = 320;
    proxy.state.nativeH = 240;
    assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 200, 100]);
  });

  // 4) A write through a raw method reference captured before seeding (hidden
  // from the property trap) is bounded by the microtask tick: the next tick
  // re-reads the live GL viewport.
  const rawViewport = proxy.state.original;
  rawViewport.call(env.gl, 7, 8, 300, 200);
  assert.deepEqual(env.state.viewport, [7, 8, 300, 200]);
  await Promise.resolve();
  assert.deepEqual(readTrackedViewport(env.gl), [7, 8, 300, 200], 'cross-tick raw-reference write is observed');
  assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [7, 8, 300, 200]);
  assert.equal(env.gl.viewport, proxy.state.wrappedViewport, 'proxy wrapper identity preserved');
  assert.ok(queries.getParameterFn() === queries.getParameterFn(), 'getParameter function identity stays stable');
  assert.deepEqual(env.errors, []);
});

test('M839: tracker getParameter identity guard and non-observable proxy contracts stay intact', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const queries = instrumentQueries(env);
  const trackedGetParameter = env.gl.getParameter;
  assert.equal(typeof trackedGetParameter, 'function');
  // Seeding must not replace the caller-visible getParameter reference.
  readTrackedViewport(env.gl);
  snapshotPipelineGLState(env.gl);
  assert.equal(env.gl.getParameter, trackedGetParameter, 'tracker retains the same getParameter function object');
  assert.equal(isFullyTrackedContext(env.gl), false, 'partial mock is never reported fully tracked');
  assert.deepEqual(readCachedTrackedParameter(env.gl, GL.VIEWPORT), { hit: true, value: [0, 0, 320, 240] }, 'tracked non-proxy viewport cache is intact');

  // With the letterbox proxy installed, the cached VIEWPORT parameter lookup
  // must not claim a hit (proxy mode reads through refreshProxiedTransform).
  const proxyEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  proxyEnv.gl.viewport(0, 60, 320, 240);
  installBootProxy(proxyEnv, { mode: 'letterbox' });
  readTrackedViewport(proxyEnv.gl);
  snapshotPipelineGLState(proxyEnv.gl);
  assert.deepEqual(readCachedTrackedParameter(proxyEnv.gl, GL.VIEWPORT), { hit: false }, 'proxy VIEWPORT is never a raw cached hit');
  assert.equal(isFullyTrackedContext(proxyEnv.gl), false);

  // A proxy without a `mapping` field stays non-observable: every proxied
  // snapshot keeps re-reading VIEWPORT/SCISSOR_BOX (existing M468 contract).
  const plainEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  plainEnv.gl.viewport(0, 60, 320, 240);
  const plainProxy = installBootProxy(plainEnv, { observable: false });
  const plainQueries = instrumentQueries(plainEnv);
  plainProxy.withBypass(() => readTrackedViewport(plainEnv.gl));
  const beforePlain = plainQueries.viewport();
  for (let i = 0; i < 4; i += 1) {
    plainProxy.withBypass(() => {
      assert.deepEqual(snapshotPipelineGLState(plainEnv.gl).viewport, [0, 60, 320, 240]);
    });
  }
  assert.equal(plainQueries.viewport() - beforePlain, 4, 'non-observable proxy still re-queries VIEWPORT per snapshot');
  assert.ok(plainQueries.scissor() >= 4, 'non-observable proxy still re-queries SCISSOR_BOX per snapshot');
  assert.deepEqual(env.errors, []);
  assert.deepEqual(plainEnv.errors, []);
});
