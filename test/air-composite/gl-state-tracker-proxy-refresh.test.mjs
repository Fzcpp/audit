import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import {
  readTrackedViewport,
  snapshotPipelineGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';

// M468 regression coverage: with air-web-boot's M990 letterbox viewport/scissor
// proxy pre-installed, readTrackedViewport must not re-query VIEWPORT via
// getParameter on every steady read, and every write path — a proxied call, a
// boot bypassed call (state.bypass flipped by withViewportProxyBypassed), or an
// external replacement of the method reference — must invalidate the memo so
// the next same-tick read returns the applied rect exactly.
//
// The tracker keeps the proxy function object in place (dispose identity +
// gl-state-tracking contract), so invalidation happens through property-access
// traps on gl.viewport/gl.scissor that return the same function object.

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

// Boot-faithful proxy (boot.mjs installGlViewportProxy + refreshLetterboxMapping):
//   - 'letterbox': computeLetterboxMapping returns a mapping, so every mapped
//     call replaces `state.mapping` with a fresh object and translates args;
//   - 'identity': full-viewport geometry makes computeLetterboxMapping return
//     null, so `state.mapping` stays null and args pass through verbatim;
//   - 'plain': no `mapping` field at all (non-observable proxy), args mapped.
// `state.bypass` mirrors boot's withViewportProxyBypassed flag: while true the
// proxy forwards args verbatim without touching the mapping.
function installBootProxy(env, { mode = 'letterbox' } = {}) {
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
  if (mode !== 'plain') {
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
    if (mode === 'identity') {
      state.mapping = null;
      return fn.call(this, x, y, w, h);
    }
    if (mode === 'letterbox') state.mapping = { rect: [x, y, w, h] };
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
      try {
        return fn();
      } finally {
        state.bypass = prev;
      }
    },
    restore() {
      gl.viewport = original;
      gl.scissor = originalScissor;
      delete gl.__airViewportProxyState;
      delete gl.__airScissorProxyState;
    },
  };
}

test('gl-state-tracker: proxied readTrackedViewport steady reads issue zero getParameter', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  const proxy = installBootProxy(env, { mode: 'letterbox' });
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

test('gl-state-tracker: identity-mapping proxy write invalidates the same-tick read', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env, { mode: 'identity' });
  const queries = instrumentQueries(env);

  assert.deepEqual(readTrackedViewport(env.gl), [0, 0, 320, 240], 'seed in identity mode');
  const before = queries.viewport();
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(readTrackedViewport(env.gl), [0, 0, 320, 240]);
  }
  assert.equal(queries.viewport() - before, 0, 'steady identity reads issue zero VIEWPORT queries');

  // Reviewer P1-1 scenario: identity mode keeps state.mapping === null, so the
  // mapping signature cannot prove the write; the property trap must.
  env.gl.viewport(0, 0, 640, 480);
  assert.equal(proxy.state.mapping, null, 'identity proxy leaves mapping null');
  assert.deepEqual(env.state.viewport, [0, 0, 640, 480]);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 0, 640, 480], 'same-tick read after identity-proxy write is exact');

  // Scissor writes through the identity proxy invalidate too.
  env.gl.scissor(1, 2, 30, 40);
  assert.deepEqual(env.state.scissorBox, [1, 2, 30, 40]);
  assert.deepEqual(snapshotPipelineGLState(env.gl).scissorBox, [1, 2, 30, 40], 'snapshot scissor exact after identity write');
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: boot bypassed write invalidates the same-tick read', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const proxy = installBootProxy(env, { mode: 'identity' });
  const queries = instrumentQueries(env);

  assert.deepEqual(readTrackedViewport(env.gl), [0, 0, 320, 240], 'seed read');
  // Reviewer P1-1 bypass scenario: boot's withViewportProxyBypassed only flips
  // state.bypass and the write calls the native method through gl.viewport.
  proxy.withBypass(() => {
    env.gl.viewport(5, 5, 100, 100);
  });
  assert.deepEqual(env.state.viewport, [5, 5, 100, 100], 'bypassed write lands verbatim');
  assert.deepEqual(readTrackedViewport(env.gl), [5, 5, 100, 100], 'same-tick read after bypassed write is exact');
  assert.equal(proxy.state.mapping, null, 'bypass does not touch the proxy mapping');

  const before = queries.viewport();
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(readTrackedViewport(env.gl), [5, 5, 100, 100]);
  }
  assert.equal(queries.viewport() - before, 0, 'steady reads after the bypassed write are query-free');
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: snapshot -> gl.viewport pin -> same-tick readTrackedViewport returns the pinned rect', () => {
  // Reviewer P1-2 production path: composite-pipeline.applyGroups snapshots,
  // pins gl.viewport(0, 0, viewport.width, viewport.height), then group-layer's
  // currentViewport() reads readTrackedViewport synchronously in the same tick.
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  installBootProxy(env, { mode: 'identity' });

  const saved = snapshotPipelineGLState(env.gl);
  assert.deepEqual(saved.viewport, [0, 0, 320, 240], 'snapshot captures pre-pin viewport');
  env.gl.viewport(0, 0, 800, 600);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 0, 800, 600], 'same-tick read returns the pinned rect');

  // Same sequence under the letterbox proxy: the pin maps into the native rect.
  const boxEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  boxEnv.gl.viewport(0, 60, 320, 240);
  installBootProxy(boxEnv, { mode: 'letterbox' });
  const boxSaved = snapshotPipelineGLState(boxEnv.gl);
  assert.deepEqual(boxSaved.viewport, [0, 60, 320, 240], 'snapshot captures pre-pin native rect');
  boxEnv.gl.viewport(0, 0, 800, 600);
  assert.deepEqual(readTrackedViewport(boxEnv.gl), [0, 60, 800, 600], 'same-tick read returns the mapped pinned rect');
  assert.deepEqual(env.errors, []);
  assert.deepEqual(boxEnv.errors, []);
});

test('gl-state-tracker: proxied readTrackedViewport re-queries at most once per microtask tick, not per read', async () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  installBootProxy(env, { mode: 'letterbox' });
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
  installBootProxy(env, { mode: 'letterbox' });
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240]);

  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.viewport(1, 2, 80, 60);
  assert.deepEqual(env.state.viewport, [1, 2, 80, 60], 'non-default framebuffer bypasses the letterbox mapping');
  assert.deepEqual(readTrackedViewport(env.gl), [1, 2, 80, 60], 'read after FBO switch is exact in the same tick');

  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  env.gl.viewport(0, 0, 200, 100);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 200, 100], 'returning to the default framebuffer re-maps exactly');

  // Non-observable proxy (no `mapping` field): writes still invalidate through
  // the property trap, and the tick memo bounds any raw-reference write.
  const plainEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  plainEnv.gl.viewport(0, 60, 320, 240);
  installBootProxy(plainEnv, { mode: 'plain' });
  assert.deepEqual(readTrackedViewport(plainEnv.gl), [0, 60, 320, 240]);
  plainEnv.gl.viewport(0, 0, 160, 120);
  assert.deepEqual(plainEnv.state.viewport, [0, 60, 160, 120]);
  assert.deepEqual(readTrackedViewport(plainEnv.gl), [0, 60, 160, 120], 'plain proxy write visible in the same tick');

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
  const proxy = installBootProxy(env, { mode: 'letterbox' });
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

test('gl-state-tracker ADR-037: proxied snapshot getParameter failure fails closed with typed error and never serves stale viewport', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 60, 320, 240);
  installBootProxy(env, { mode: 'letterbox' });
  assert.deepEqual(snapshotPipelineGLState(env.gl).viewport, [0, 60, 320, 240], 'seed caches applied viewport');

  const boom = new Error('proxied VIEWPORT query failure');
  const rawGetParameter = env.gl.getParameter;
  env.gl.getParameter = function failingViewportQuery(pname) {
    if (pname === GL.VIEWPORT) throw boom;
    return rawGetParameter.call(this, pname);
  };
  assert.throws(
    () => snapshotPipelineGLState(env.gl),
    (err) => err && err.name === 'RenderContractError' && err.code === 'GLTRACKER_GET_PARAMETER_FAILED' && err.cause === boom,
    'snapshot must throw typed GLTRACKER_GET_PARAMETER_FAILED with cause, never return the cached [0, 60, 320, 240]',
  );
});
