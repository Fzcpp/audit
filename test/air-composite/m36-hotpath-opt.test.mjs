import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createElementFilterPass } from '../../src/air-composite/filter-exec.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import {
  readTrackedRenderbuffer,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';
import { buildSeparableKernel } from '../../src/air-composite/blur.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))),
  {},
).exports;
const CORE_VALUE_BINDING = { exports: coreExports, memory: coreExports.memory };

let priorValueProvider = null;
test.before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(CORE_VALUE_BINDING);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

// M36 regression coverage for the post-M11 hot-path cleanup: every composite
// entry point (pipeline, backdrop pass, element-filter pass, blur executor,
// FBO pool) now reads entry GL state through the shared per-context tracker
// cache instead of polling getParameter/isEnabled per snapshot. After a
// one-time seed/warm-up frame, steady-state frames must issue zero state
// queries while preserving exact restore behaviour (including host-side
// state changes between frames and the no-query-channel fallbacks).

function instrumentStateQueries(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const originalIsEnabled = gl.isEnabled;
  let getParameterCalls = 0;
  let isEnabledCalls = 0;
  gl.getParameter = function countedGetParameter(pname) {
    getParameterCalls += 1;
    return originalGetParameter.apply(this, arguments);
  };
  gl.isEnabled = function countedIsEnabled(cap) {
    isEnabledCalls += 1;
    return originalIsEnabled.apply(this, arguments);
  };
  return {
    count: () => getParameterCalls + isEnabledCalls,
    reset() {
      getParameterCalls = 0;
      isEnabledCalls = 0;
    },
    restore() {
      gl.getParameter = originalGetParameter;
      gl.isEnabled = originalIsEnabled;
    },
  };
}

function makeBackdropItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [40, 50, 80, 60],
    rect: [40, 50, 80, 60],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeBlurSpy() {
  const calls = [];
  const fn = (opts) => {
    calls.push(opts);
    return {
      passCount: 3,
      drawCalls: 3,
      blurPx: opts.blurPx,
      region: opts.region.slice(),
    };
  };
  fn.calls = calls;
  return fn;
}

function makeFilterItem() {
  const state = buildFilterState('brightness(1.5) grayscale(1)');
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.8,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: state.blurPx,
      blurPx: state.blurPx,
      steps: state.steps,
      alpha: state.alpha,
      filterAlpha: state.filterAlpha,
      needsOffscreenPass: state.needsOffscreenPass,
      supported: state.supported,
      unsupported: state.unsupported,
      state,
    },
  };
}

test('m36 tracker: snapshotTrackedGLState seeds once, then tracks host mutations (incl. renderbuffer) with zero queries', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.enable(GL.BLEND);
  const queries = instrumentStateQueries(env);

  const seeded = snapshotTrackedGLState(gl);
  assert.equal(seeded.hasStateQuery, true);
  assert.equal(seeded.caps.BLEND, true, 'seed reads the live cap state');
  assert.ok(queries.count() > 0, 'first snapshot seeds from getParameter/isEnabled');

  // Host-side mutations between frames, all through tracked setters.
  const fb = env.createFramebuffer();
  const rb = gl.createRenderbuffer();
  gl.viewport(5, 6, 111, 222);
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  gl.disable(GL.BLEND);
  gl.bindRenderbuffer(GL.RENDERBUFFER, rb);

  queries.reset();
  const snap = snapshotTrackedGLState(gl);
  assert.equal(queries.count(), 0, 'steady-state snapshot issues no state queries');
  assert.deepEqual(snap.viewport, [5, 6, 111, 222]);
  assert.equal(snap.drawFb, fb);
  assert.equal(snap.caps.BLEND, false, 'host disable between frames is reflected');
  assert.equal(snap.renderbuffer, rb, 'renderbuffer binding is tracked');
  assert.equal(readTrackedRenderbuffer(gl), rb);
  assert.equal(queries.count(), 0);
  queries.restore();
});

test('m36 fbo-pool: steady acquire/release issues zero state queries; withTarget restores a null draw binding and the caller viewport', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const queries = instrumentStateQueries(env);

  const warm = pool.acquire({ width: 64, height: 48 });
  pool.release(warm);

  queries.reset();
  const handle = pool.acquire({ width: 64, height: 48 });
  pool.release(handle);
  assert.equal(queries.count(), 0, 'steady acquire/release must not poll GL state');
  assert.equal(pool.getStats().inUse, 0);

  // Null DRAW binding is a real binding: withTarget must restore it (not a
  // stale pool mirror) and restore the caller viewport exactly.
  const held = pool.acquire({ width: 64, height: 48 });
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  gl.viewport(7, 8, 300, 200);
  queries.reset();
  pool.withTarget(held, () => {
    assert.equal(env.state.framebuffers.draw, held.framebuffer);
  });
  assert.equal(queries.count(), 0, 'withTarget steady path issues no state queries');
  assert.equal(env.state.framebuffers.draw, null, 'null draw binding restored, not a stale mirror');
  assert.deepEqual(env.state.viewport, [7, 8, 300, 200], 'caller viewport restored');
  pool.release(held);
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m36 backdrop pass: steady per-item frame (spy executor) issues zero state queries', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl, fboPool: pool, blur: blurSpy });
  const queries = instrumentStateQueries(env);

  const warm = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(warm.ok, true);
  assert.equal(warm.appliedCount, 1);

  queries.reset();
  const res = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(queries.count(), 0, 'backdrop steady frame must not poll GL state per item');
  assert.equal(pool.getStats().inUse, 0, 'all pooled FBOs released');
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m36 backdrop pass: steady gaussian frame through the real blur executor issues zero state queries', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);
  const hostFb = env.createFramebuffer();
  const hostTex = env.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, hostTex);
  gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 320, 240);
  gl.bindTexture(GL.TEXTURE_2D, null);
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, hostTex, 0);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, algorithm: 'gaussian' });
  const queries = instrumentStateQueries(env);

  const warm = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));

  queries.reset();
  const res = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(queries.count(), 0, 'blur executor steady frame must not poll GL state');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m36 element filter pass: steady colour-composite frame issues zero state queries', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl, fboPool: pool });
  const queries = instrumentStateQueries(env);
  const makeCtx = () => ({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [makeFilterItem()], viewport: { width: 320, height: 240, dpr: 1 } },
  });

  const warm = pass.composite(makeCtx());
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.equal(warm.appliedCount, 1);

  queries.reset();
  const res = pass.composite(makeCtx());
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(queries.count(), 0, 'element-filter steady frame must not poll GL state');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m36 composite pipeline: steady frame with a backdrop item issues zero state queries end to end', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const blurSpy = makeBlurSpy();
  const pipeline = createCompositePipeline({ gl, fboPool: pool, blur: blurSpy });
  const queries = instrumentStateQueries(env);
  const makeCtx = () => ({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [makeBackdropItem()] },
    packed: { floatCount: 0 },
    timestamp: 0,
  });

  const warm = pipeline.composite(makeCtx());
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.equal(warm.appliedCount, 1);

  queries.reset();
  const res = pipeline.composite(makeCtx());
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(queries.count(), 0, 'pipeline steady frame must not poll GL state at any layer');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m36 clear color: non-finite COLOR_CLEAR_VALUE passes through verbatim and restore re-applies it (tracker + backdrop pass)', () => {
  // Seed path: a hostile/broken wrapper whose getParameter(COLOR_CLEAR_VALUE)
  // returns a non-finite tuple. The pre-tracker backdrop snapshot kept any
  // length>=4 clear color verbatim (`[Number(raw[0]), ...]`) and restore
  // re-applied it via gl.clearColor, so the tracked path must do the same —
  // the default (omitted guard) and the finiteQuads backdrop delegation all
  // pass it through; only the opt-in `clearColorFiniteGuard: true` nulls it.
  const seedEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  seedEnv.state.clearColor = [NaN, 1, 1, 1];
  const seededDefault = snapshotTrackedGLState(seedEnv.gl, { finiteQuads: true });
  const seededPlain = snapshotTrackedGLState(seedEnv.gl);
  assert.ok(Array.isArray(seededDefault.clearColor), 'finiteQuads delegation keeps the clear color non-null');
  assert.ok(Number.isNaN(seededDefault.clearColor[0]), 'NaN component preserved verbatim (seed path)');
  assert.deepEqual(seededDefault.clearColor.slice(1), [1, 1, 1]);
  assert.ok(Number.isNaN(seededPlain.clearColor[0]), 'default snapshot keeps NaN verbatim');
  const guarded = snapshotTrackedGLState(seedEnv.gl, { clearColorFiniteGuard: true });
  assert.equal(guarded.clearColor, null, 'opt-in guard nulls a non-finite clear color');
  const shortEnv = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  shortEnv.state.clearColor = [NaN, 1];
  assert.equal(snapshotTrackedGLState(shortEnv.gl).clearColor, null, 'length guard still applies');

  // End-to-end: the backdrop pass must restore the caller's non-finite clear
  // color after the (spy) blur runs — i.e. restore issues clearColor(NaN,1,1,1)
  // exactly as the legacy snapshot/restore pair did, never skipping it.
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  gl.viewport(0, 0, 400, 300);
  gl.clearColor(NaN, 1, 1, 1);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const spy = (opts) => {
    gl.clearColor(0, 0, 0, 0);
    return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx, region: opts.region.slice() };
  };
  const pass = createBackdropBlurPass({ gl, fboPool: pool, blur: spy });
  const res = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.ok(Number.isNaN(env.state.clearColor[0]), 'caller non-finite clear color restored verbatim');
  assert.deepEqual(env.state.clearColor.slice(1), [1, 1, 1]);
  const clearColorCalls = env.callsTo('clearColor').map((c) => c.args);
  assert.ok(
    clearColorCalls.some((args) => Number.isNaN(args[0]) && args[1] === 1 && args[2] === 1 && args[3] === 1),
    'restore re-applied clearColor(NaN,1,1,1)',
  );
  assert.deepEqual(env.errors, []);
});

test('m36 separable kernel cache: identical inputs return equal copies, mutation cannot poison the cache, invalid input still throws', () => {
  const first = buildSeparableKernel(1.5, 3);
  const second = buildSeparableKernel(1.5, 3);
  assert.deepEqual(second, first);
  assert.notEqual(second, first, 'each call returns its own copy');
  first[0] = 999;
  assert.deepEqual(buildSeparableKernel(1.5, 3), second, 'mutating a returned kernel must not poison later calls');
  assert.throws(() => buildSeparableKernel(Number.NaN), RangeError);
  assert.throws(() => buildSeparableKernel(1.5, 999), RangeError);
});
