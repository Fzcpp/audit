import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createElementFilterPass } from '../../src/air-composite/filter-exec.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import {
  readTrackedViewport,
  readTrackedCapEnabled,
} from '../../src/air-composite/gl-state-tracker.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M462 perf regression coverage for the composite hot path: steady-state
// frames must stay query-free and must not emit no-op cap restores, and empty
// segments must short-circuit with the complete result shape and zero GL work.

const CAP_KEYS = new Set([GL.BLEND, GL.SCISSOR_TEST, GL.STENCIL_TEST, GL.DEPTH_TEST]);
const OTHER_GL_METHODS = [
  'bindFramebuffer', 'bindTexture', 'useProgram', 'viewport', 'scissor',
  'activeTexture', 'clear', 'clearColor', 'bindVertexArray', 'drawArrays',
];

function instrument(gl) {
  const counts = {
    getParameter: 0,
    isEnabled: 0,
    capWrites: 0,
    glCalls: 0,
    reset() {
      this.getParameter = 0;
      this.isEnabled = 0;
      this.capWrites = 0;
      this.glCalls = 0;
    },
  };
  const origGetParameter = gl.getParameter;
  const origIsEnabled = gl.isEnabled;
  const origEnable = gl.enable;
  const origDisable = gl.disable;
  gl.getParameter = function countedGetParameter(...args) {
    counts.getParameter += 1;
    return origGetParameter.apply(this, args);
  };
  gl.isEnabled = function countedIsEnabled(...args) {
    counts.isEnabled += 1;
    return origIsEnabled.apply(this, args);
  };
  gl.enable = function countedEnable(...args) {
    if (CAP_KEYS.has(args[0])) counts.capWrites += 1;
    return origEnable.apply(this, args);
  };
  gl.disable = function countedDisable(...args) {
    if (CAP_KEYS.has(args[0])) counts.capWrites += 1;
    return origDisable.apply(this, args);
  };
  for (const name of OTHER_GL_METHODS) {
    const orig = gl[name];
    if (typeof orig !== 'function') continue;
    gl[name] = function countedOther(...args) {
      counts.glCalls += 1;
      return orig.apply(this, args);
    };
  }
  return counts;
}

function makeBackdropItem() {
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
  };
}

function makeSpyExecutor() {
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

function makePipelineEnv() {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  const counts = instrument(gl);
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const backdropPass = createBackdropBlurPass({ gl, fboPool: pool, algorithm: 'gaussian' });
  const elementFilterPass = createElementFilterPass({ gl, fboPool: pool });
  const pipeline = createCompositePipeline({ gl, fboPool: pool, backdropPass, elementFilterPass });
  return { env, gl, counts, pool, backdropPass, elementFilterPass, pipeline };
}

test('m462 composite pipeline: steady-state frame issues zero getParameter/isEnabled after the seed frame', () => {
  const { env, counts, pool, pipeline } = makePipelineEnv();
  const ctx = () => ({
    viewport: { width: 400, height: 300, dpr: 1 },
    plan: { items: [makeBackdropItem()], viewport: { width: 400, height: 300, dpr: 1 } },
  });
  const warm = pipeline.composite(ctx());
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.equal(warm.appliedCount, 1);
  assert.ok(counts.getParameter + counts.isEnabled > 0, 'seed frame reads live GL state once');

  counts.reset();
  const res = pipeline.composite(ctx());
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(counts.getParameter, 0, 'steady frame must not poll getParameter');
  assert.equal(counts.isEnabled, 0, 'steady frame must not poll isEnabled');
  assert.equal(pool.getStats().inUse, 0, 'all pooled FBOs released');
  assert.deepEqual(env.errors, []);
});

test('m462 backdrop pass: steady frame skips no-op cap restores when tracked caps already match the entry state', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  const counts = instrument(gl);
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, blur: makeSpyExecutor() });
  const frame = () => pass.apply({
    items: [makeBackdropItem()],
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  const warm = frame();
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.equal(warm.appliedCount, 1);

  counts.reset();
  const res = frame();
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(counts.getParameter, 0, 'steady frame must not poll getParameter');
  assert.equal(counts.isEnabled, 0, 'steady frame must not poll isEnabled');
  assert.equal(counts.capWrites, 0, 'entry caps unchanged: restore emits no enable/disable');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m462 empty segment short-circuit: pipeline.composite returns the complete no-op shape with zero GL work', () => {
  const { env, counts, pool, pipeline } = makePipelineEnv();
  const warm = pipeline.composite({
    viewport: { width: 400, height: 300, dpr: 1 },
    plan: { items: [makeBackdropItem()], viewport: { width: 400, height: 300, dpr: 1 } },
  });
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));

  counts.reset();
  const empty = pipeline.composite({
    viewport: { width: 400, height: 300, dpr: 1 },
    plan: { items: [], viewport: { width: 400, height: 300, dpr: 1 } },
  });
  assert.equal(counts.glCalls, 0, 'empty segment issues no FBO/texture/program/state calls');
  assert.equal(counts.getParameter, 0);
  assert.equal(counts.isEnabled, 0);
  assert.equal(counts.capWrites, 0);
  assert.equal(empty.ok, true);
  assert.equal(empty.noop, true);
  assert.equal(empty.applied, false);
  assert.equal(empty.appliedCount, 0);
  assert.equal(empty.skippedCount, 0);
  assert.equal(empty.itemCount, 0);
  assert.equal(empty.filterAppliedCount, 0);
  assert.equal(empty.filterSkippedCount, 0);
  assert.equal(empty.filterItemCount, 0);
  assert.equal(empty.liveCanvas, false);
  assert.equal(empty.liveCanvasItems, 0);
  assert.equal(empty.flushedSnapshots, 0);
  assert.deepEqual(empty.snapshotSources, []);
  assert.equal(empty.backdropResult, null);
  assert.equal(empty.backdrop, null);
  assert.equal(empty.filterResult, null);
  assert.equal(empty.filter, null);
  assert.deepEqual(empty.layers, []);
  assert.deepEqual(empty.layerResults, []);
  assert.deepEqual(empty.phaseOrder, ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
  assert.deepEqual(empty.viewport, { width: 400, height: 300, dpr: 1 });
  assert.equal(empty.timestamp, null);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m462 empty backdrop apply returns the complete empty result shape with zero GL work', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  const counts = instrument(gl);
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, blur: makeSpyExecutor() });
  assert.equal(pass.apply({ items: [makeBackdropItem()] }).ok, true);

  counts.reset();
  const empty = pass.apply({ items: [], viewport: { width: 400, height: 300, dpr: 1 } });
  assert.equal(counts.glCalls, 0, 'empty apply issues no GL calls');
  assert.equal(counts.getParameter, 0);
  assert.equal(counts.isEnabled, 0);
  assert.equal(empty.ok, true);
  assert.equal(empty.itemCount, 0);
  assert.equal(empty.count, 0);
  assert.equal(empty.appliedCount, 0);
  assert.equal(empty.skippedCount, 0);
  assert.equal(empty.passCount, 0);
  assert.equal(empty.drawCalls, 0);
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.results, []);
  assert.deepEqual(empty.errors, []);
  assert.equal(typeof empty.algorithm, 'string');
  assert.ok(Array.isArray(empty.passOrder) && empty.passOrder.length > 0);
  assert.equal(empty.liveCanvas, true);
  assert.equal(empty.liveCanvasItems, 0);
  assert.equal(empty.flushedSnapshots, 0);
  assert.deepEqual(empty.snapshotSources, []);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m462 tracker cache: reads are isolated copies, input changes are visible immediately, and no-query contexts return null', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);

  const first = readTrackedViewport(gl);
  assert.deepEqual(first, [0, 0, 320, 240]);
  first[0] = 99;
  first[2] = 1;
  const second = readTrackedViewport(gl);
  assert.deepEqual(second, [0, 0, 320, 240], 'caller mutation must not pollute the cache');
  assert.notEqual(first, second, 'each read returns a fresh copy');

  gl.viewport(5, 6, 111, 222);
  assert.deepEqual(readTrackedViewport(gl), [5, 6, 111, 222], 'viewport write is visible immediately');

  assert.equal(readTrackedCapEnabled(gl, 'BLEND'), false);
  gl.enable(gl.BLEND);
  assert.equal(readTrackedCapEnabled(gl, 'BLEND'), true, 'enable is visible immediately');
  gl.disable(gl.BLEND);
  assert.equal(readTrackedCapEnabled(gl, 'BLEND'), false, 'disable is visible immediately');

  const noQuery = { drawingBufferWidth: 10, drawingBufferHeight: 10 };
  assert.equal(readTrackedViewport(noQuery), null, 'no query channel returns null for the fallback path');
  assert.equal(readTrackedCapEnabled(noQuery, 'BLEND'), false, 'no isEnabled channel reports false');
});


// Mirrors air-web-boot's M990 letterbox proxy (boot.mjs installGlViewportProxy):
// un-bypassed default-framebuffer viewport()/scissor() calls map into the
// letterbox rect (the boot proxy reads FRAMEBUFFER_BINDING via getParameter on
// each mapped call) and keep the same markers on the wrappers and context.
function installLetterboxProxy(gl, mapping) {
  const originalViewport = gl.viewport;
  const originalScissor = gl.scissor;
  const state = { original: originalViewport, originalScissor, bypass: false };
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
  const wrappedViewport = function airViewportProxy(x, y, w, h) {
    if (!shouldMap()) return originalViewport.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return originalViewport.call(this, nx, ny, nw, nh);
  };
  const wrappedScissor = function airScissorProxy(x, y, w, h) {
    if (!shouldMap()) return originalScissor.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return originalScissor.call(this, nx, ny, nw, nh);
  };
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(gl, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  return state;
}

test('m462 letterbox proxy: steady backdrop and pipeline frames add zero getParameter over the pre-M462 baseline', () => {
  // Pre-M462 baseline with the boot letterbox proxy installed: the tracker
  // reads VIEWPORT + SCISSOR_BOX per snapshot (2 getParameter each), so a
  // steady backdrop frame issued 8 getParameter and a steady pipeline frame
  // issued 12 — plus 8/12 unconditional no-op cap writes. The diff-aware
  // restore must not add any query and must drop the cap writes to zero.
  {
    const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
    const gl = env.gl;
    gl.viewport(0, 0, 400, 300);
    installLetterboxProxy(gl, (x, y, w, h) => [x, y + 60, w, h]);
    const counts = instrument(gl);
    const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = createBackdropBlurPass({ gl, fboPool: pool, blur: makeSpyExecutor() });
    const frame = () => pass.apply({
      items: [makeBackdropItem()],
      viewport: { width: 400, height: 300, dpr: 1 },
    });
    const warm = frame();
    assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
    assert.equal(warm.appliedCount, 1);

    counts.reset();
    const res = frame();
    assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
    assert.equal(res.appliedCount, 1);
    assert.ok(counts.getParameter <= 8, `proxy steady backdrop must not exceed the 8-query baseline, got ${counts.getParameter}`);
    assert.equal(counts.isEnabled, 0, 'proxy mode never polls isEnabled');
    assert.equal(counts.capWrites, 0, 'proxy steady frame skips no-op cap restores');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
    const gl = env.gl;
    gl.viewport(0, 0, 400, 300);
    installLetterboxProxy(gl, (x, y, w, h) => [x, y + 60, w, h]);
    const counts = instrument(gl);
    const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
    const pipeline = createCompositePipeline({ gl, fboPool: pool, blur: makeSpyExecutor() });
    const ctx = () => ({
      viewport: { width: 400, height: 300, dpr: 1 },
      plan: { items: [makeBackdropItem()], viewport: { width: 400, height: 300, dpr: 1 } },
    });
    const warm = pipeline.composite(ctx());
    assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
    assert.equal(warm.appliedCount, 1);

    counts.reset();
    const res = pipeline.composite(ctx());
    assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
    assert.equal(res.appliedCount, 1);
    assert.ok(counts.getParameter <= 12, `proxy steady pipeline must not exceed the 12-query baseline, got ${counts.getParameter}`);
    assert.equal(counts.isEnabled, 0, 'proxy mode never polls isEnabled');
    assert.equal(counts.capWrites, 0, 'proxy steady pipeline frame skips no-op cap restores');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});

test('m462 untracked fallback: steady backdrop frame keeps the pre-M462 query counts and restores caps unconditionally', () => {
  // Non-writable viewport makes the tracker fall back to per-snapshot reads:
  // pre-M462 steady backdrop frame issued 44 getParameter + 10 isEnabled and
  // restored all 4 caps unconditionally (8 cap writes across the two restores).
  // The diff-aware restore must add zero queries here and must keep restoring
  // every saved cap (no trusted live cap cache exists in this mode).
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const gl = env.gl;
  gl.viewport(0, 0, 400, 300);
  const counts = instrument(gl);
  Object.defineProperty(gl, 'viewport', { value: gl.viewport, writable: false, configurable: false });
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, blur: makeSpyExecutor() });
  const frame = () => pass.apply({
    items: [makeBackdropItem()],
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  const warm = frame();
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.equal(warm.appliedCount, 1);

  counts.reset();
  const res = frame();
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.ok(counts.getParameter <= 44, `fallback steady frame must not exceed the 44-query baseline, got ${counts.getParameter}`);
  assert.ok(counts.isEnabled <= 10, `fallback steady frame must not exceed the 10-isEnabled baseline, got ${counts.isEnabled}`);
  assert.equal(counts.capWrites, 8, 'fallback restore re-applies all four saved caps on both restores');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m462 tracked caps: executor cap changes are restored and a post-seed enable/disable replacement falls back to unconditional restore', () => {
  // Executor disables all four caps during the item; restore must re-enable
  // them even though the tracker's cache saw them enabled at entry.
  {
    const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
    const gl = env.gl;
    gl.viewport(0, 0, 400, 300);
    gl.enable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.enable(gl.DEPTH_TEST);
    const counts = instrument(gl);
    const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
    const blur = (opts) => {
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.DEPTH_TEST);
      return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx, region: opts.region.slice() };
    };
    const pass = createBackdropBlurPass({ gl, fboPool: pool, blur });
    const frame = () => pass.apply({ items: [makeBackdropItem()], viewport: { width: 400, height: 300, dpr: 1 } });
    assert.equal(frame().ok, true);
    counts.reset();
    assert.equal(frame().ok, true);
    assert.equal(counts.capWrites, 8, 'all four caps re-enabled on both restores');
    assert.equal(counts.getParameter, 0);
    assert.equal(counts.isEnabled, 0);
    for (const cap of [gl.BLEND, gl.SCISSOR_TEST, gl.STENCIL_TEST, gl.DEPTH_TEST]) {
      assert.equal(env.state.enabled.has(cap), true, 'changed cap restored to entry value');
    }
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  // Host replaces enable/disable after the tracker seeded: the cap cache is
  // stale, so the restore must not trust it and must re-apply every saved cap.
  {
    const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
    const gl = env.gl;
    gl.viewport(0, 0, 400, 300);
    gl.enable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.enable(gl.DEPTH_TEST);
    const counts = instrument(gl);
    const preEnable = gl.enable;
    const preDisable = gl.disable;
    const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
    const blur = (opts) => {
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx, region: opts.region.slice() };
    };
    const pass = createBackdropBlurPass({ gl, fboPool: pool, blur });
    const frame = () => pass.apply({ items: [makeBackdropItem()], viewport: { width: 400, height: 300, dpr: 1 } });
    assert.equal(frame().ok, true);
    gl.enable = preEnable;
    gl.disable = preDisable;
    counts.reset();
    assert.equal(frame().ok, true);
    assert.equal(counts.getParameter, 0, 'replacement fallback stays query-free');
    assert.ok(counts.capWrites >= 8, 'untrusted cache: all four caps re-applied on both restores');
    for (const cap of [gl.BLEND, gl.SCISSOR_TEST, gl.STENCIL_TEST, gl.DEPTH_TEST]) {
      assert.equal(env.state.enabled.has(cap), true, 'cap restored despite post-seed wrapper replacement');
    }
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});
