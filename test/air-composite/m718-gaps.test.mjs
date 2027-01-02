import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createLayerCompositor } from '../../src/air-composite/group-layer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))),
  {},
).exports;
const CORE_VALUE_ADAPTER = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });

let priorValueProvider = null;
test.before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => CORE_VALUE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});
import {
  runBackdropPass,
  normalizeRadii,
  normalizeTintColor,
} from '../../src/air-composite/blur.mjs';
import {
  createBackdropBlurPass,
  BACKDROP_BLUR_ERROR_CODES,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import {
  buildFilterMatrix,
  applyFilterMatrix,
  composeFilterMatrices,
  filterMatrixFor,
} from '../../src/air-composite/filters.mjs';

const ITEM = Object.freeze({ role: 'backdrop-blur', bounds: [10, 10, 50, 50], blur: 4 });
const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

// G1: normalizeRadii used `Number(v) || 0`, turning NaN/Infinity radii into 0 (square corners)
// instead of failing. Direct callers and beginGroup radii/clipPath radii shared the helper, while
// the backdrop pass's parseRadii was already strict — so a typo silently produced the wrong mask.
test('m718 radii: non-finite radii fail closed; missing radii still default to 0', () => {
  for (const bad of [NaN, Infinity, -Infinity, [NaN, 4], [8, Infinity], { topLeft: NaN }, { tl: 'x' }]) {
    assert.throws(() => normalizeRadii(bad, 100, 100), RangeError, `rejects ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(normalizeRadii(undefined, 100, 100), [0, 0, 0, 0]);
  assert.deepEqual(normalizeRadii(null, 100, 100), [0, 0, 0, 0]);
  assert.deepEqual(normalizeRadii([undefined, 4], 100, 100), [0, 4, 0, 4]);
  assert.deepEqual(normalizeRadii(7, 100, 100), [7, 7, 7, 7]);
  assert.deepEqual(normalizeRadii(-3, 100, 100), [0, 0, 0, 0], 'finite negative radii still clamp to 0');

  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  assert.throws(() => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], radii: NaN }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], radii: [NaN] }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], clipPath: { radii: NaN } }), RangeError);
  assert.equal(pool.getStats().inUse, 0, 'rejected before/without leaking an FBO');
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);
});

// G2 (M706 follow-up #4, alpha half): normalizeTintColor defaulted a present non-finite alpha to
// 1 (fully opaque) while non-finite RGB channels became 0 — so [r,g,b,NaN] silently rendered as
// an opaque tint instead of failing like every other numeric input in the module.
test('m718 tint: present non-finite alpha fails closed; missing alpha still defaults to opaque', () => {
  for (const bad of [[1, 0, 0, NaN], [1, 0, 0, Infinity], [1, 0, 0, 'x'], { r: 255, g: 0, b: 0, a: NaN }]) {
    assert.throws(() => normalizeTintColor(bad), RangeError, `rejects ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(normalizeTintColor([0.2, 0.4, 0.6]), [0.2, 0.4, 0.6, 1], 'missing alpha defaults to 1');
  assert.deepEqual(normalizeTintColor([255, 0, 0, 0.5]), [1, 0, 0, 0.5]);
  const hexTint = normalizeTintColor('#ff000080');
  assert.deepEqual(hexTint.slice(0, 3), [1, 0, 0], 'hex channels normalize exactly');
  assert.ok(
    Math.abs(hexTint[3] - 128 / 255) <= 1e-6,
    `hex alpha ${hexTint[3]} ~= ${128 / 255} (f32 kernel rounding)`,
  );
});

// G3: targetOriginX/Y reached gl.viewport unvalidated (NaN produced compositeViewport [NaN,...]
// and a mock INVALID_VALUE draw), and the ctx-level forwarding was missing in composite() and
// the pipeline (callOpts worked, rawCtx did not — unlike sourceBounds added in M706 G6).
test('m718 backdrop origins: non-finite targetOrigin fails closed; ctx origins forward through composite() and pipeline', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  for (const badOpts of [{ targetOriginX: NaN }, { targetOriginY: Infinity }, { targetOriginX: 'x' }]) {
    assert.throws(
      () => pass.apply([ITEM], { ...badOpts, throwOnError: false }),
      (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
      `rejects ${JSON.stringify(badOpts)} by throwing`,
    );
    assert.throws(
      () => pass.apply([ITEM], badOpts),
      (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS
        && err.appliedCount === undefined,
    );
  }
  assert.throws(
    () => pass.apply([ITEM], { targetOriginX: NaN }),
    (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, [], 'no invalid viewport reached GL');

  // Direct executor: finite origins still shift the composite viewport (regression guard).
  const targetTex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, targetTex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, 400, 300);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const targetFb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, targetFb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, targetTex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  const ok = pass.apply([ITEM], { targetFramebuffer: targetFb, targetViewport: [0, 0, 400, 300], targetOriginX: 5, targetOriginY: 6 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.items[0].result.compositeViewport, [5, 246, 50, 50]);

  const seen = [];
  const spyPass = createBackdropBlurPass({ gl: env.gl, blur: (opts) => { seen.push(opts); return { passCount: 0 }; } });
  spyPass.composite({ plan: { items: [ITEM] }, targetOriginX: 7, targetOriginY: 8 });
  assert.equal(seen[0].targetOriginX, 7);
  assert.equal(seen[0].targetOriginY, 8);

  const pipeSeen = [];
  const pipeline = createCompositePipeline({
    gl: env.gl,
    blur: (opts) => { pipeSeen.push(opts); return { passCount: 0 }; },
  });
  pipeline.composite({ plan: { items: [ITEM] }, targetOriginX: 9 });
  assert.equal(pipeSeen[0].targetOriginX, 9, 'pipeline forwards rawCtx targetOriginX');
  pipeline.composite({ plan: { items: [ITEM] } }, { targetOriginX: 11 });
  assert.equal(pipeSeen[1].targetOriginX, 11, 'pipeline forwards callOpts targetOriginX');

  // Direct runBackdropPass fails closed on the same fields.
  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 2, targetFramebuffer: targetFb, targetViewport: [0, 0, 400, 300], targetOriginX: NaN }),
    RangeError,
  );
  assert.equal(pool.getStats().inUse, 0);
});

// G4: runBackdropPass sourceBounds accepted only plain arrays; typed arrays were silently
// ignored (full-viewport bounds) and short arrays were silently ignored instead of failing.
test('m718 backdrop bounds: typed-array sourceBounds honored; malformed sourceBounds fails closed', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });

  const typed = runBackdropPass({
    gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0,
    sourceBounds: new Float64Array([0, 0, 1000, 1000]),
  });
  assert.deepEqual(typed.snapshot.sourceBounds, [0, 0, 1000, 1000]);
  assert.equal(typed.snapshot.clipped, false);

  const plain = runBackdropPass({
    gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0,
    sourceBounds: [0, 0, 30, 30],
  });
  assert.deepEqual(plain.snapshot.sourceBounds, [0, 0, 30, 30]);
  assert.equal(plain.snapshot.clipped, true);

  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0, sourceBounds: [0, 0] }),
    RangeError,
  );
  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0, sourceBounds: { x: 0, y: 0, width: 100, height: 100 } }),
    TypeError,
  );
  assert.equal(pool.getStats().inUse, 0, 'malformed bounds release the snapshot handle');
  assert.deepEqual(env.errors, []);
});

// G5: runBackdropPass targetViewport accepted only array-likes with length >= 4; the object form
// (documented for the backdrop pass in M706 G5) silently fell back to the full viewport, and
// NaN entries produced a NaN compositeViewport.
test('m718 backdrop bounds: object-form targetViewport honored; non-finite entries fail closed', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const makeTarget = () => {
    const tex = env.createTexture();
    env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
    env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, 400, 300);
    env.gl.bindTexture(env.gl.TEXTURE_2D, null);
    const fb = env.createFramebuffer();
    env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
    env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
    env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
    return fb;
  };

  const fromObject = runBackdropPass({
    gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0,
    targetFramebuffer: makeTarget(), targetViewport: { x: 5, y: 6, width: 200, height: 150 },
  });
  assert.deepEqual(fromObject.compositeViewport, [15, 96, 50, 50]);

  const fromArray = runBackdropPass({
    gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0,
    targetFramebuffer: makeTarget(), targetViewport: [5, 6, 200, 150],
  });
  assert.deepEqual(fromArray.compositeViewport, [15, 96, 50, 50]);

  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0, targetFramebuffer: makeTarget(), targetViewport: [NaN, 0, 200, 150] }),
    RangeError,
  );
  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 0, targetFramebuffer: makeTarget(), targetViewport: [5, 6, 200] }),
    RangeError,
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

// G6: factories createFboPool/createLayerCompositor raw-destructured null options (M706 noted
// follow-up). computeBucket(NaN) returned {width: NaN} instead of failing like acquire.
test('m718 factories: null options fail with a structured TypeError; computeBucket validates like acquire', () => {
  const env = createMockGL();
  assert.throws(
    () => createFboPool(null),
    (err) => err instanceof TypeError && /options object is required/.test(err.message),
  );
  assert.throws(
    () => createLayerCompositor(null),
    (err) => err instanceof TypeError && /options object is required/.test(err.message),
  );
  assert.throws(() => createFboPool({}), TypeError, 'missing gl still fails as before');

  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  for (const [w, h] of [[NaN, 10], [10, Infinity], [-5, 10], [0, 10], ['x', 10]]) {
    assert.throws(() => pool.computeBucket(w, h), RangeError, `rejects ${String(w)}x${String(h)}`);
  }
  assert.deepEqual(pool.computeBucket(10, 10), { width: 32, height: 32 });
  assert.deepEqual(pool.computeBucket(100, 10), { width: 128, height: 32 });
});

// G7: composeFilterMatrices/buildFilterMatrix/applyFilterMatrix never validated step matrix,
// offset or per-step alpha finiteness (M706 fixed the descriptor alpha only). NaN steps silently
// composed into NaN outputs. buildFilterMatrix also reset every step alpha to 1, so composing a
// descriptor with per-step alphas after the round-trip disagreed with applyFilterMatrix.
test('m718 filters: step matrix/offset/alpha finiteness enforced; per-step alpha survives the descriptor round-trip', () => {
  assert.throws(() => composeFilterMatrices([{ matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1] }]), RangeError);
  assert.throws(() => composeFilterMatrices([{ matrix: IDENTITY, offset: [Infinity, 0, 0] }]), RangeError);
  assert.throws(() => composeFilterMatrices([{ matrix: IDENTITY, alpha: NaN }]), RangeError);
  assert.throws(() => composeFilterMatrices([{ matrix: IDENTITY, alpha: 'x' }]), RangeError);
  assert.throws(
    () => buildFilterMatrix({ steps: [{ matrix: IDENTITY, alpha: NaN }], alpha: 1 }),
    RangeError,
  );

  const halved = buildFilterMatrix({
    steps: [{ name: 'opacity-step', matrix: IDENTITY, offset: [0, 0, 0], alpha: 0.5 }],
    alpha: 1,
  });
  assert.equal(halved.steps[0].alpha, 0.5, 'per-step alpha preserved (not reset to 1)');
  assert.equal(halved.composed.alpha, 1, 'descriptor alpha stays the top-level alpha');
  assert.equal(composeFilterMatrices(halved.steps).alpha, 0.5, 'composition multiplies the preserved step alpha');
  // applyFilterMatrix applies the descriptor alpha (halved.alpha === 1 here), so the preserved
  // per-step alpha does not double-apply — matching the pre-existing stepwise contract where
  // every step alpha is 1 and the descriptor alpha carries the opacity.
  assert.deepEqual(applyFilterMatrix(halved, [1, 0.5, 0.25]), [1, 0.5, 0.25]);
  const withAlpha = buildFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0], alpha: 1 }], alpha: 0.5 });
  assert.deepEqual(applyFilterMatrix(withAlpha, [1, 0.5, 0.25]), [0.5, 0.25, 0.125, 0.5], 'descriptor alpha applied once, output premultiplied + alpha appended');

  // Valid steps still compose exactly as before.
  const composed = composeFilterMatrices([filterMatrixFor('brightness', 2), filterMatrixFor('opacity', 0.25)]);
  assert.equal(composed.alpha, 0.25);
  assert.deepEqual(applyFilterMatrix(buildFilterMatrix('brightness(2)'), [0.2, 0.4, 0.6]).slice(0, 3), [0.4, 0.8, 1]);
});

// G8 (M706 follow-up #4, rgb half): applyFilterMatrix propagated NaN rgb/matrix/offset into
// shader-ready output (clamp01 leaves NaN untouched) instead of failing like its alpha check.
test('m718 filters: applyFilterMatrix fails closed on non-finite rgb/matrix/offset; finite out-of-range still clamps', () => {
  assert.throws(() => applyFilterMatrix(IDENTITY, [NaN, 0.5, 0.5]), RangeError);
  assert.throws(() => applyFilterMatrix(IDENTITY, [0.5, Infinity, 0.5]), RangeError);
  assert.throws(() => applyFilterMatrix(IDENTITY, [0.5, 0.5, 0.5, NaN]), RangeError);
  assert.throws(() => applyFilterMatrix([NaN, 0, 0, 0, 1, 0, 0, 0, 1], [0.5, 0.5, 0.5]), RangeError);
  assert.throws(() => applyFilterMatrix(IDENTITY, [0.5, 0.5, 0.5], [NaN, 0, 0]), RangeError);
  assert.throws(
    () => applyFilterMatrix({ steps: [{ matrix: IDENTITY, offset: ['x', 0, 0] }] }, [0.5, 0.5, 0.5]),
    RangeError,
  );
  assert.throws(
    () => applyFilterMatrix({ matrix: [1, 0, 0, 0, 1, 0, 0, 0, Infinity], offset: [0, 0, 0] }, [0.5, 0.5, 0.5]),
    RangeError,
  );
  // Finite out-of-range channels keep the documented clamp behaviour.
  assert.deepEqual(applyFilterMatrix(IDENTITY, [2, -1, 0.5]), [1, 0, 0.5]);
  assert.deepEqual(applyFilterMatrix(IDENTITY, [0.5, 0.5, 0.5, 2]), [0.5, 0.5, 0.5, 1]);
});
