import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as blurModule from '../../src/air-composite/blur.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const backdrop = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const {
  createBackdropBlurPass,
  computeBackdropBlurRegion,
  resolveBackdropBlurUnits,
  sanitizeSourceBounds,
  resolveSourceValidRect,
  clampSourceTextureToEdge,
  BACKDROP_BLUR_ERROR_CODES,
} = backdrop;

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 160, 120],
    rect: [10, 20, 160, 120],
    radius: [8, 8, 8, 8],
    blur: 7,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeSpy(gl) {
  const calls = [];
  const fn = (opts) => {
    // Record caller GL texture state as observed by the executor (P1-1).
    if (gl) {
      try {
        opts.callerActiveTexture = gl.getParameter(GL.ACTIVE_TEXTURE);
        const savedActive = opts.callerActiveTexture;
        gl.activeTexture(GL.TEXTURE0);
        opts.callerUnit0Texture = gl.getParameter(GL.TEXTURE_BINDING_2D);
        gl.activeTexture(savedActive);
      } catch {
        opts.callerActiveTexture = undefined;
      }
    }
    calls.push(opts);
    return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx };
  };
  fn.calls = calls;
  return fn;
}

function gaussianWeights(sigma, radius) {
  const w = [];
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    w.push(v);
    sum += v;
  }
  return w.map((v) => v / sum);
}

test('m985: CSS blur(7px) maps to sigma=7 device px with blurScale factor 1 (direct helper)', () => {
  assert.equal(typeof resolveBackdropBlurUnits, 'function');
  const u = resolveBackdropBlurUnits(7, 1);
  assert.equal(u.cssBlurRadius, 7);
  assert.equal(u.blurSigma, 7, 'CSS blur(Npx) sigma is N');
  assert.equal(u.blurSigmaPx, 7);
  assert.equal(u.sigma, 7);
  assert.equal(u.blurPx, 7, 'executor blurPx is device-px radius (half-res kernel sigma = blurPx/2)');
  assert.equal(u.kernelSigma, 3.5);
  assert.equal(u.blurIsZero, false);

  const scaled = resolveBackdropBlurUnits(7, 2);
  assert.equal(scaled.blurSigma, 14);
  assert.equal(scaled.blurPx, 14);
  assert.equal(scaled.kernelSigma, 7);

  const zero = resolveBackdropBlurUnits(0, 2);
  assert.equal(zero.blurSigma, 0);
  assert.equal(zero.blurPx, 0);
  assert.equal(zero.kernelSigma, 0);
  assert.equal(zero.blurIsZero, true);

  assert.throws(() => resolveBackdropBlurUnits(Number.NaN, 1), (e) => e.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM);
  assert.throws(() => resolveBackdropBlurUnits(7, 0), (e) => e.code === BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS);
  assert.throws(() => resolveBackdropBlurUnits(7, Number.NaN), (e) => e.code === BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS);
});

test('m985: blur(7px) passOpts carry exact sigma/kernelSigma and matching Gaussian kernel ratios', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const spy = makeSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, blur: spy });
  const res = pass.apply([makeItem({ blur: 7 })], { viewport: [0, 0, 400, 300] });
  assert.equal(res.ok, true);
  assert.equal(spy.calls.length, 1);
  const call = spy.calls[0];
  assert.equal(call.blurCss, 7);
  assert.equal(call.cssBlurRadius, 7);
  assert.equal(call.blurSigma, 7);
  assert.equal(call.blurSigmaPx, 7);
  assert.equal(call.sigma, 7);
  assert.equal(call.blurPx, 7, 'executor unit: blur.mjs builds sigma=blurPx/2 at half res, effective device sigma = blurPx = 7');
  assert.equal(call.kernelSigma, 3.5);
  assert.equal(call.blurIsZero, false);
  assert.equal(res.items[0].blurSigma, 7);
  assert.equal(res.items[0].kernelSigma, 3.5);
  assert.equal(res.items[0].blurPx, 7);

  // The kernel blur.mjs builds for this pass is exactly sigma=kernelSigma
  // (3.5) truncated at ceil(3.5*3)=11 taps — verify the numeric ratios the
  // shader would receive match a hand-computed Gaussian sigma=3.5 kernel,
  // and that the two-pass half-res blur's effective device sigma is 7.
  const kernel = blurModule.buildSeparableKernel(3.5, 11);
  const expected = gaussianWeights(3.5, 11);
  assert.equal(kernel.length, expected.length);
  for (let i = 0; i < kernel.length; i += 1) {
    assert.ok(Math.abs(kernel[i] - expected[i]) < 1e-12, `kernel[${i}] ${kernel[i]} vs ${expected[i]}`);
  }
  assert.ok(Math.abs(kernel.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  // centre/neighbour ratio for sigma=3.5: exp(-1/(2*3.5^2))
  const ratio = kernel[12] / kernel[11];
  assert.ok(Math.abs(ratio - Math.exp(-1 / (2 * 3.5 * 3.5))) < 1e-12, `ratio ${ratio}`);
});

test('m985: gaussian algorithm end-to-end uploads sigma=3.5 kernel weights for CSS blur(7px)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, algorithm: 'gaussian' });
  const res = pass.apply([makeItem({ blur: 7, bounds: [40, 50, 120, 90] })]);
  assert.equal(res.ok, true);
  assert.equal(res.items[0].blurSigma, 7);
  assert.equal(res.items[0].kernelSigma, 3.5);
  assert.deepEqual(env.errors, []);

  const gaussProg = blurModule.createCompositePrograms(env.gl).gaussianH;
  const draws = env.drawsWithProgram(gaussProg);
  assert.ok(draws.length >= 1);
  const weights = draws[0].uniforms.u_weights;
  const expected = gaussianWeights(3.5, 11);
  assert.equal(weights.length, expected.length + 0, 'kernel length (blur.mjs may pad to radius)');
  // blur.mjs uploads a Float32Array(kernel); compare element-wise with tolerance for float32.
  for (let i = 0; i < Math.min(weights.length, expected.length); i += 1) {
    assert.ok(Math.abs(weights[i] - expected[i]) < 1e-6, `u_weights[${i}] ${weights[i]} vs ${expected[i]}`);
  }
  assert.ok(Math.abs(weights.reduce((a, b) => a + b, 0) - 1) < 1e-5);
  assert.equal(pool.getStats().inUse, 0);
});

test('m985: blurScale/dpr scale sigma in device px (CSS 7 at dpr 2 -> sigma 14, kernelSigma 7)', () => {
  const spy = makeSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: spy, viewport: { width: 200, height: 150, dpr: 2 } });
  const res = pass.apply([makeItem({ blur: 7, bounds: [10, 10, 60, 50] })]);
  assert.equal(res.ok, true);
  assert.equal(spy.calls[0].blurCss, 7);
  assert.equal(spy.calls[0].blurSigma, 14);
  assert.equal(spy.calls[0].kernelSigma, 7);
  assert.equal(spy.calls[0].blurPx, 14);

  const geo = computeBackdropBlurRegion(makeItem({ blur: 7 }), { scale: 1, blurScale: 3, viewportWidth: 800, viewportHeight: 600 });
  assert.equal(geo.blurCss, 7);
  assert.equal(geo.blurSigma, 21);
  assert.equal(geo.kernelSigma, 10.5);
  assert.equal(geo.blurPx, 21);
  assert.equal(geo.blurIsZero, false);
});

test('m985: sourceTexture gets CLAMP_TO_EDGE texParameteri on unit 0 with caller binding restored', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const callerTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, callerTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 400, 300);

  const srcTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, srcTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 400, 300);
  srcTex.params.set(GL.TEXTURE_WRAP_S, 0x2901); // REPEAT
  srcTex.params.set(GL.TEXTURE_WRAP_T, 0x2901);
  env.gl.bindTexture(GL.TEXTURE_2D, callerTex);

  const spy = makeSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, blur: spy });
  const res = pass.apply([makeItem({ blur: 7 })], { viewport: [0, 0, 400, 300], sourceTexture: srcTex });
  assert.equal(res.ok, true);
  assert.equal(srcTex.params.get(GL.TEXTURE_WRAP_S), GL.CLAMP_TO_EDGE, 'WRAP_S clamped to edge');
  assert.equal(srcTex.params.get(GL.TEXTURE_WRAP_T), GL.CLAMP_TO_EDGE, 'WRAP_T clamped to edge');
  assert.equal(res.items[0].sourceTextureClamped, true);
  assert.equal(res.items[0].edgeClamp, 'CLAMP_TO_EDGE');
  assert.equal(spy.calls[0].edgeClamp, 'CLAMP_TO_EDGE');
  assert.equal(spy.calls[0].wrapMode, 'CLAMP_TO_EDGE');
  // Caller unit-0 binding restored after the clamp (executor spy does not rebind).
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE0), callerTex);
  assert.deepEqual(env.errors, []);
});

test('m985: clamp helper preserves caller state when ACTIVE_TEXTURE is TEXTURE1 (P1-1)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const tex0 = env.createTexture();
  const tex1 = env.createTexture();
  const srcTex = env.createTexture();
  srcTex.params.set(GL.TEXTURE_WRAP_S, 0x2901); // REPEAT
  srcTex.params.set(GL.TEXTURE_WRAP_T, 0x2901);

  // Caller state: tex0 bound on unit 0, tex1 bound on unit 1, unit 1 active.
  env.gl.activeTexture(GL.TEXTURE0);
  env.gl.bindTexture(GL.TEXTURE_2D, tex0);
  env.gl.activeTexture(GL.TEXTURE1);
  env.gl.bindTexture(GL.TEXTURE_2D, tex1);
  assert.equal(env.state.activeTexture, GL.TEXTURE1);

  const clamped = clampSourceTextureToEdge(env.gl, srcTex);
  assert.equal(clamped, true);
  assert.equal(srcTex.params.get(GL.TEXTURE_WRAP_S), GL.CLAMP_TO_EDGE);
  assert.equal(srcTex.params.get(GL.TEXTURE_WRAP_T), GL.CLAMP_TO_EDGE);
  // Both units' bindings + the active unit survive the helper.
  assert.equal(env.state.activeTexture, GL.TEXTURE1, 'ACTIVE_TEXTURE restored');
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE0), tex0, 'unit-0 binding not clobbered with active-unit texture');
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE1), tex1, 'unit-1 binding intact');
  assert.deepEqual(env.errors, []);
});

test('m985: apply() preserves TEXTURE1 caller state around the source clamp (P1-1)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);

  const tex0 = env.createTexture();
  const tex1 = env.createTexture();
  const srcTex = env.createTexture();
  env.gl.activeTexture(GL.TEXTURE0);
  env.gl.bindTexture(GL.TEXTURE_2D, tex0);
  env.gl.activeTexture(GL.TEXTURE1);
  env.gl.bindTexture(GL.TEXTURE_2D, tex1);
  assert.equal(env.state.activeTexture, GL.TEXTURE1);

  const spy = makeSpy(env.gl);
  const pass = createBackdropBlurPass({ gl: env.gl, blur: spy });
  const res = pass.apply([makeItem({ blur: 7 })], { viewport: [0, 0, 400, 300], sourceTexture: srcTex });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].sourceTextureClamped, true);
  assert.equal(srcTex.params.get(GL.TEXTURE_WRAP_S), GL.CLAMP_TO_EDGE);
  // The executor observes the caller's classes unchanged, and the outer
  // snapshot/restore at apply() exit leaves the same state behind.
  assert.equal(spy.calls[0].callerActiveTexture, GL.TEXTURE1);
  assert.equal(spy.calls[0].callerUnit0Texture, tex0);
  assert.equal(env.state.activeTexture, GL.TEXTURE1, 'active unit restored after apply');
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE0), tex0, 'unit-0 binding intact after apply');
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE1), tex1, 'unit-1 binding intact after apply');
  assert.deepEqual(env.errors, []);
});

test('m985: clampSourceTextureToEdge is a no-op (false) for missing textures and propagates hostile getter errors after restoring state', () => {
  const env = createMockGL();
  assert.equal(clampSourceTextureToEdge(env.gl, null), false);
  assert.equal(clampSourceTextureToEdge(env.gl, undefined), false);
  assert.equal(clampSourceTextureToEdge(env.gl, 42), false);
  assert.equal(clampSourceTextureToEdge(null, {}), false);
  const hostile = new Proxy({}, {
    get() { throw new Error('hostile texture getter'); },
  });
  const activeBefore = env.state.activeTexture;
  assert.throws(
    () => clampSourceTextureToEdge(env.gl, hostile),
    (err) => err instanceof Error && /hostile texture getter/.test(String(err.message)),
    'hostile texture getter error propagates instead of being swallowed',
  );
  assert.equal(env.state.activeTexture, activeBefore, 'active texture unit restored in finally');
});

test('m985: sourceValidRect/sourceUvRect pin the snapshot sub-rect; absent sizes fall back to full texture', () => {
  const rect = resolveSourceValidRect({ sourceBounds: [10, 20, 210, 170], sourceWidth: 400, sourceHeight: 300 });
  assert.deepEqual([...rect], [10 / 400, 20 / 300, 210 / 400, 170 / 300]);
  assert.deepEqual([...resolveSourceValidRect({})], [0, 0, 1, 1]);
  assert.deepEqual([...resolveSourceValidRect({ sourceWidth: Number.NaN })], [0, 0, 1, 1]);

  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const srcTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, srcTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 400, 300);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  const spy = makeSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, blur: spy });
  const res = pass.apply([makeItem({ blur: 7 })], {
    viewport: [0, 0, 400, 300],
    sourceTexture: srcTex,
    sourceBounds: [10, 20, 210, 170],
    sourceWidth: 400,
    sourceHeight: 300,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(spy.calls[0].sourceBounds, [10, 20, 210, 170]);
  assert.deepEqual(spy.calls[0].sourceValidRect, [10 / 400, 20 / 300, 210 / 400, 170 / 300]);
  assert.deepEqual(spy.calls[0].sourceUvRect, [10 / 400, 20 / 300, 210 / 400, 170 / 300]);
  assert.deepEqual(res.items[0].sourceValidRect, [10 / 400, 20 / 300, 210 / 400, 170 / 300]);
});

test('m985: NaN/hostile source sizes are sanitised away (no NaN reaches the executor)', () => {
  assert.deepEqual(sanitizeSourceBounds([0, 0, NaN, 10], 128, 64), { bounds: null, width: 128, height: 64 });
  assert.deepEqual(sanitizeSourceBounds(undefined, Number.NaN, Number.POSITIVE_INFINITY), { bounds: null, width: null, height: null });
  assert.deepEqual(sanitizeSourceBounds('hostile', '128', {}), { bounds: null, width: 128, height: null });

  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const srcTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, srcTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 400, 300);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  const spy = makeSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, blur: spy });
  const res = pass.apply([makeItem({ blur: 7 })], {
    viewport: [0, 0, 400, 300],
    sourceTexture: srcTex,
    sourceWidth: Number.NaN,
    sourceHeight: Number.POSITIVE_INFINITY,
    sourceBounds: [0, 0, Number.NaN, 50],
  });
  assert.equal(res.ok, true);
  assert.equal(spy.calls[0].sourceWidth, undefined);
  assert.equal(spy.calls[0].sourceHeight, undefined);
  assert.equal(spy.calls[0].sourceBounds, undefined);
  assert.deepEqual(spy.calls[0].sourceValidRect, [0, 0, 1, 1]);
  assert.deepEqual(env.errors, []);
});

test('m985: blur(0) issues zero blur-chain draws (one identity composite only) and zero sigma', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply([makeItem({ blur: 0 })]);
  assert.equal(res.ok, true);
  assert.equal(res.items[0].blurIsZero, true);
  assert.equal(res.items[0].blurSigma, 0);
  assert.equal(res.items[0].kernelSigma, 0);
  assert.equal(res.items[0].blurPx, 0);
  assert.deepEqual(res.items[0].result.passes.map((p) => p.kind), ['composite'], 'zero blur: composite only, zero blur-chain draws');
  assert.equal(res.items[0].passCount, 1);
  assert.equal(res.items[0].drawCalls, 1);
  assert.equal(env.state.drawHistory.length, 1, 'exactly one draw total');
  assert.equal(res.items[0].result.plan.passes.length, 0);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);

  // Spy path: custom executor sees blurIsZero + zero units, never NaN/negative.
  const spy = makeSpy();
  const passSpy = createBackdropBlurPass({ gl: createMockGL().gl, blur: spy });
  const resSpy = passSpy.apply([makeItem({ blur: 0 })], { viewport: [0, 0, 400, 300] });
  assert.equal(resSpy.ok, true);
  assert.equal(spy.calls[0].blurIsZero, true);
  assert.equal(spy.calls[0].blurSigma, 0);
  assert.equal(spy.calls[0].kernelSigma, 0);
  assert.equal(spy.calls[0].blurPx, 0);
});

test('m985: NaN blur radius fails closed structured (INVALID_ITEM) with zero executor calls', () => {
  const spy = makeSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: spy });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 'abc']) {
    assert.throws(
      () => pass.apply([makeItem({ blur: bad })], { throwOnError: false, viewport: [0, 0, 400, 300] }),
      (err) => err
        && err.name === 'BackdropBlurPassError'
        && err instanceof RangeError
        && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `blur=${String(bad)} throws typed INVALID_ITEM`,
    );
  }
  assert.equal(spy.calls.length, 0);
  assert.throws(
    () => resolveBackdropBlurUnits(Number.NaN, 1),
    (e) => e.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM && e.name === 'BackdropBlurPassError',
  );
  // computeBackdropBlurRegion surfaces the same structured failure.
  assert.throws(
    () => computeBackdropBlurRegion(makeItem({ blur: Number.NaN }), { viewportWidth: 400, viewportHeight: 300 }),
    (e) => e.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
  );
});

test('m985: missing/hostile backdrop handles never throw bare TypeErrors out of apply (structured or tolerated)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const spy = makeSpy(env.gl);
  const pass = createBackdropBlurPass({ gl: env.gl, blur: spy });

  // Null/undefined sourceTexture simply means live-canvas mode (no clamp).
  const resNull = pass.apply([makeItem({ blur: 4 })], { viewport: [0, 0, 400, 300], sourceTexture: null });
  assert.equal(resNull.ok, true);
  assert.equal(resNull.items[0].snapshotSource, 'live-canvas');
  assert.equal(resNull.items[0].sourceTextureClamped, undefined);

  // Primitive sourceTexture is forwarded verbatim to the executor (host
  // owns texture validity); the wrapper clamp is a no-op and must not
  // throw, and must report clamped=false (P1-2: no false edge evidence).
  const resPrim = pass.apply([makeItem({ blur: 4 })], { viewport: [0, 0, 400, 300], sourceTexture: 42 });
  assert.equal(resPrim.ok, true);
  assert.equal(spy.calls[spy.calls.length - 1].sourceTexture, 42);
  assert.equal(resPrim.items[0].sourceTextureClamped, false, 'primitive texture was never clamped');
  assert.deepEqual(env.errors, []);

  // Proxy-hostile sourceTexture: ADR-037 fail-closed throws typed pass error with cause.
  const hostile = new Proxy({}, {
    get() { throw new Error('hostile texture getter'); },
  });
  assert.throws(
    () => pass.apply([makeItem({ blur: 4 })], { viewport: [0, 0, 400, 300], sourceTexture: hostile }),
    (err) => err
      && err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED
      && err.cause
      && /hostile texture getter/.test(String(err.cause.message)),
    'hostile sourceTexture throws BackdropBlurPassError wrapping hostile texture getter cause',
  );
});

test('m985: pooled snapshot textures carry CLAMP_TO_EDGE from fbo-pool creation (live-canvas path)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, algorithm: 'gaussian' });
  const res = pass.apply([makeItem({ blur: 7 })]);
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  // Every texture the pool allocated during the pass got CLAMP_TO_EDGE wraps.
  for (const tex of env.state.textures) {
    if (tex.storage) {
      assert.equal(tex.params.get(GL.TEXTURE_WRAP_S), GL.CLAMP_TO_EDGE);
      assert.equal(tex.params.get(GL.TEXTURE_WRAP_T), GL.CLAMP_TO_EDGE);
    }
  }
  assert.equal(pool.getStats().inUse, 0);
});
