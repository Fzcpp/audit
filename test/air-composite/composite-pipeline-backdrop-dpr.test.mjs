import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const { createCompositePipeline } = await import(srcModuleUrl('composite-pipeline.mjs'));
const { backdropFilterPassPlan } = await import(srcModuleUrl('blur.mjs'));

// M1311: composite-pipeline backdrop capture bounds + dpr scaling.
// Module convention (backdrop-blur-pass.mjs resolveDprAndScales):
//   dpr = callOpts.dpr ?? viewport.dpr ?? factory dpr ?? 1
//   scale = callOpts.scale ?? callOpts.pixelScale ?? factory scale ?? dpr
//   blurScale = callOpts.blurScale ?? factory blurScale ?? scale
// CSS bounds/rect/radius/blur are CSS px (top-left origin); region/radius/
// blurPx/viewport handed to the blur executor are physical device px.
// Canonical scenario below: CSS viewport 800x600 at dpr 2 -> physical
// 1600x1200; item CSS rect [10,20,100,80], blur 6, radius 8 must reach the
// executor as region [20,40,200,160], blurPx 12, radii [16,16,16,16],
// viewport 1600x1200 — never CSS values against a 2x frame (quarter-size
// backdrop) and never doubled values against a CSS frame (2x oversize).

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeFilterItem(overrides = {}) {
  const state = buildFilterState('brightness(1.5)');
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: 0,
      blurPx: 0,
      steps: state.steps,
      alpha: 1,
      filterAlpha: 1,
      needsOffscreenPass: true,
      supported: true,
      unsupported: [],
      state,
    },
    ...overrides,
  };
}

function makeBlurSpy() {
  const calls = [];
  const fn = (opts) => {
    calls.push(opts);
    return { passCount: 2, drawCalls: 2, blurPx: opts.blurPx, region: opts.region.slice() };
  };
  fn.calls = calls;
  return fn;
}

function assertPhysicalBackdrop(call, label) {
  assert.deepEqual(call.region, [20, 40, 200, 160], `${label}: region scaled to physical px`);
  assert.equal(call.blurPx, 12, `${label}: blurPx scaled by blurScale`);
  assert.equal(call.viewportWidth, 1600, `${label}: viewportWidth is physical`);
  assert.equal(call.viewportHeight, 1200, `${label}: viewportHeight is physical`);
  assert.deepEqual(call.radius, [16, 16, 16, 16], `${label}: radii scaled with the region`);
}

const CSS_VP = { width: 800, height: 600 };
const plan = () => ({ items: [makeItem()] });
const ctxFor = (extra = {}) => ({ viewport: CSS_VP, plan: plan(), packed: null, timestamp: 0, ...extra });

test('M1311 composite(ctx): viewport.dpr=2 scales region/blur/viewport to physical px', () => {
  const env = createMockGL({ defaultViewportWidth: 1600, defaultViewportHeight: 1200 });
  const spy = makeBlurSpy();
  const pipe = createCompositePipeline({ gl: env.gl, blur: spy });
  const res = pipe.composite({ viewport: { ...CSS_VP, dpr: 2 }, plan: plan(), packed: null, timestamp: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assertPhysicalBackdrop(spy.calls[0], 'viewport.dpr');
  assert.deepEqual(env.errors, []);
  pipe.dispose();
});

test('M1311 composite(ctx): ctx-level dpr/scale/blurScale/pixelScale reach the backdrop step', () => {
  const cases = [
    ['ctx.dpr', { dpr: 2 }, undefined],
    ['ctx.scale', { scale: 2 }, undefined],
    ['ctx.pixelScale', { pixelScale: 2 }, undefined],
    ['callOpts.dpr', {}, { dpr: 2 }],
    ['callOpts.pixelScale', {}, { pixelScale: 2 }],
    ['factory dpr', {}, undefined, { dpr: 2 }],
    ['factory pixelScale', {}, undefined, { pixelScale: 2 }],
  ];
  for (const [label, ctxExtra, callOpts, factoryOpts] of cases) {
    const env = createMockGL({ defaultViewportWidth: 1600, defaultViewportHeight: 1200 });
    const spy = makeBlurSpy();
    const pipe = createCompositePipeline({ gl: env.gl, blur: spy, ...(factoryOpts || {}) });
    const res = pipe.composite(ctxFor(ctxExtra), callOpts);
    assert.equal(res.ok, true, label);
    assertPhysicalBackdrop(spy.calls[0], label);
    assert.deepEqual(env.errors, [], label);
    pipe.dispose();
  }
  // blurScale without scale: geometry stays CSS but sigma scales — the
  // documented decoupling, pinned so it cannot silently eat the dpr factor.
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const spy = makeBlurSpy();
  const pipe = createCompositePipeline({ gl: env.gl, blur: spy });
  const res = pipe.composite(ctxFor({ blurScale: 2 }));
  assert.equal(res.ok, true);
  assert.deepEqual(spy.calls[0].region, [10, 20, 100, 80]);
  assert.equal(spy.calls[0].blurPx, 12);
  assert.equal(spy.calls[0].viewportWidth, 800);
  pipe.dispose();
});

test('M1311 precedence: explicit call-opt dpr wins over ctx dpr (no double scaling)', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const spy = makeBlurSpy();
  const pipe = createCompositePipeline({ gl: env.gl, blur: spy });
  const res = pipe.composite(ctxFor({ dpr: 2 }), { dpr: 1 });
  assert.equal(res.ok, true);
  assert.deepEqual(spy.calls[0].region, [10, 20, 100, 80], 'call-opt dpr=1 cancels the ctx dpr');
  assert.equal(spy.calls[0].blurPx, 6);
  assert.equal(spy.calls[0].viewportWidth, 800);
  pipe.dispose();
});

test('M1311 snapshot(): offscreen capture allocated at physical size and present stays in that frame', () => {
  const cases = [
    ['viewport.dpr', { viewport: { ...CSS_VP, dpr: 2 }, plan: plan(), packed: null, timestamp: 0 }, undefined, {}],
    ['ctx.dpr', ctxFor({ dpr: 2 }), undefined, {}],
    ['callOpts.dpr', ctxFor(), { dpr: 2 }, {}],
    ['factory dpr', ctxFor(), undefined, { dpr: 2 }],
  ];
  for (const [label, ctx, callOpts, factoryOpts] of cases) {
    const env = createMockGL({ defaultViewportWidth: 1600, defaultViewportHeight: 1200 });
    env.gl.viewport(0, 0, 1600, 1200);
    const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
    const acquires = [];
    const origAcquire = pool.acquire.bind(pool);
    pool.acquire = (opts) => { acquires.push({ ...opts }); return origAcquire(opts); };
    const spy = makeBlurSpy();
    const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, blur: spy, ...factoryOpts });
    const snap = pipe.snapshot(ctx, callOpts);
    assert.ok(snap, `${label}: snapshot present`);
    // The pool buckets sizes up (power-of-two-ish), so the acquire request is
    // the physical size even when the pooled texture itself is padded.
    const capture = acquires.find((a) => a.width === 1600 && a.height === 1200);
    assert.ok(capture, `${label}: capture FBO requested at physical 1600x1200, got ${JSON.stringify(acquires)}`);
    assert.ok(snap.sourceWidth >= capture.width && snap.sourceHeight >= capture.height,
      `${label}: pooled texture covers the physical capture (${snap.sourceWidth}x${snap.sourceHeight})`);
    assert.deepEqual(Array.from(snap.viewport), [0, 0, 1600, 1200], `${label}: snapshot viewport is physical`);
    const res = snap.present({ viewport: ctx.viewport, plan: ctx.plan });
    assert.equal(res.ok, true, label);
    assertPhysicalBackdrop(spy.calls[0], `${label} present`);
    assert.deepEqual(env.errors, [], label);
    pipe.dispose();
  }
});

test('M1311 end-to-end (real executor): 2x region, UVs inside [0,1], no feedback-loop errors', () => {
  const env = createMockGL({ defaultViewportWidth: 1600, defaultViewportHeight: 1200 });
  env.gl.viewport(0, 0, 1600, 1200);
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
  env.gl.viewport(0, 0, 1600, 1200);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const hostTex = env.createTexture();
  env.gl.activeTexture(GL.TEXTURE0);
  env.gl.bindTexture(GL.TEXTURE_2D, hostTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 1600, 1200);
  const hostFb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, hostTex, 0);
  env.gl.viewport(0, 0, 1600, 1200);
  const res = pipe.composite({
    viewport: { ...CSS_VP, dpr: 2 },
    plan: plan(),
    packed: null,
    timestamp: 0,
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.deepEqual(res.backdrop.items[0].region, [20, 40, 200, 160], 'reported region is physical px');
  assert.deepEqual(env.errors, [], 'no GL errors (feedback loop / out-of-range copies) at 2x');

  const composite = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.ok(composite, 'composite-back draw recorded');
  assert.deepEqual(composite.uniforms.u_rect, [20, 40, 200, 160], 'composite quad rect in physical px');
  const uv = composite.uniforms.u_uvRect;
  assert.ok(uv[0] >= 0 && uv[1] >= 0 && uv[2] <= 1 && uv[3] >= 0 && uv[2] > uv[0] && uv[3] > uv[1],
    `u_uvRect stays inside [0,1]: ${JSON.stringify(uv)}`);
  const srcTex = composite.textures.u_texture;
  assert.ok(uv[2] <= 1 && uv[3] <= 1, 'sampled sub-rect never escapes the snapshot texture');

  // The same physical rect through the pure planner: sourceUvRect derives
  // from physical/viewport ratios, so dpr cancels instead of doubling.
  const pure = backdropFilterPassPlan({
    rect: [20, 40, 200, 160],
    blurPx: 12,
    viewportWidth: 1600,
    viewportHeight: 1200,
  });
  assert.deepEqual(pure.clampedRect, [20, 40, 200, 160]);
  assert.ok(pure.sourceUvRect[2] > 20 / 1600 && pure.sourceUvRect[2] < 400 / 1600,
    `sourceUvRect x1 ${pure.sourceUvRect[2]} is a fraction of the physical frame`);
  assert.ok(pure.sourceUvRect.every((v) => v >= 0 && v <= 1));
  assert.ok(srcTex);
  pipe.dispose();
});

test('M1311 element-filter step honours the same ctx pixel mapping', () => {
  const env = createMockGL({ defaultViewportWidth: 1600, defaultViewportHeight: 1200 });
  env.gl.viewport(0, 0, 1600, 1200);
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const res = pipe.composite({
    viewport: CSS_VP,
    plan: { items: [makeFilterItem()] },
    packed: null,
    timestamp: 0,
    dpr: 2,
  });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1, 'filter item applied at 2x');
  const item = res.filterResult.items[0];
  assert.deepEqual(item.region, [200, 100, 160, 80], 'filter region scaled to physical px');
  assert.deepEqual(env.errors, []);
  pipe.dispose();
});

test('M1311 dpr=1 regression: CSS geometry passes through unscaled', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const spy = makeBlurSpy();
  const pipe = createCompositePipeline({ gl: env.gl, blur: spy });
  const res = pipe.composite({ viewport: { ...CSS_VP, dpr: 1 }, plan: plan(), packed: null, timestamp: 0 });
  assert.equal(res.ok, true);
  assert.deepEqual(spy.calls[0].region, [10, 20, 100, 80]);
  assert.equal(spy.calls[0].blurPx, 6);
  assert.equal(spy.calls[0].viewportWidth, 800);
  assert.equal(spy.calls[0].viewportHeight, 600);
  assert.deepEqual(spy.calls[0].radius, [8, 8, 8, 8]);
  pipe.dispose();
});
