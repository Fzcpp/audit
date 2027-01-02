import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL, GL_CONSTANTS as GL, approxArray } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createLayerCompositor } from '../../src/air-composite/group-layer.mjs';
import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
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
import {
  runBackdropPass,
  backdropFilterPassPlan,
  normalizeRect,
} from '../../src/air-composite/blur.mjs';
import {
  createBackdropBlurPass,
  computeBackdropBlurRegion,
  BACKDROP_BLUR_ERROR_CODES,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import {
  createCompositePipeline,
  COMPOSITE_PIPELINE_ERROR_CODES,
} from '../../src/air-composite/composite-pipeline.mjs';
import {
  parseCssFilter,
  filterMatrixFor,
  buildFilterState,
  buildFilterMatrix,
  applyFilterMatrix,
} from '../../src/air-composite/filters.mjs';

const ITEM = Object.freeze({ role: 'backdrop-blur', bounds: [10, 10, 50, 50], blur: 4 });

function makeTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  return { fb, tex };
}

// G1: ADR-037 group-layer requires blendFuncSeparate/blendEquationSeparate and fails closed
// without invoking non-separate fallbacks when either entry point is missing.
test('m706 blend restore: group layer fails closed without Separate entry points and never calls non-Separate fallbacks', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  let blendFuncCalls = 0;
  const baseBlendFunc = env.gl.blendFunc.bind(env.gl);
  env.gl.blendFunc = (...args) => { blendFuncCalls += 1; return baseBlendFunc(...args); };
  delete env.gl.blendFuncSeparate;
  env.state.blendFunc = [9, 9, 9, 9];
  assert.throws(
    () => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40], premultiplied: false }),
    (err) => err.code === 'GROUP_LAYER_GL_CAPABILITY_MISSING' && /blendFuncSeparate/.test(err.message),
  );
  assert.equal(blendFuncCalls, 0, 'blendFunc fallback never invoked');
  assert.deepEqual(env.state.blendFunc, [9, 9, 9, 9], 'caller blendFunc untouched');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);

  const env2 = createMockGL();
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp2 = createLayerCompositor({ gl: env2.gl, fboPool: pool2 });
  let blendEquationCalls = 0;
  const baseBlendEquation = env2.gl.blendEquation.bind(env2.gl);
  env2.gl.blendEquation = (...args) => { blendEquationCalls += 1; return baseBlendEquation(...args); };
  env2.gl.blendEquationSeparate = undefined;
  env2.state.blendEquation = [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT];
  assert.throws(
    () => comp2.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] }),
    (err) => err.code === 'GROUP_LAYER_GL_CAPABILITY_MISSING' && /blendEquationSeparate/.test(err.message),
  );
  assert.equal(blendEquationCalls, 0, 'blendEquation fallback never invoked');
  assert.deepEqual(env2.state.blendEquation, [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT], 'caller equation untouched');
  assert.equal(pool2.getStats().inUse, 0);
  assert.equal(comp2.getStackDepth(), 0);
  assert.deepEqual(env2.errors, []);
});

test('m706 blend restore: pipeline layers and custom backdrop blurs cannot leak fallback blend writes', () => {
  const env = createMockGL();
  delete env.gl.blendFuncSeparate;
  env.state.blendFunc = [8, 8, 8, 8];
  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      name: 'blend-writer',
      run() {
        env.gl.blendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
        throw new Error('blend-writer boom');
      },
    }],
  });
  assert.throws(() => pipeline.composite({ plan: { items: [] } }), /blend-writer boom/);
  assert.deepEqual(env.state.blendFunc, [8, 8, 8, 8], 'blend restored on layer failure');

  const env2 = createMockGL();
  env2.gl.blendEquationSeparate = undefined;
  env2.state.blendEquation = [GL.FUNC_ADD, GL.FUNC_ADD];
  const pass = createBackdropBlurPass({
    gl: env2.gl,
    blur: () => {
      env2.gl.blendEquation(GL.FUNC_SUBTRACT);
      return { passCount: 0 };
    },
  });
  const res = pass.apply([ITEM]);
  assert.equal(res.ok, true);
  assert.deepEqual(env2.state.blendEquation, [GL.FUNC_ADD, GL.FUNC_ADD], 'backdrop pass restored caller equation');
});

// G2: object rects with numeric left/top used `bounds.left || 0`, turning NaN into 0 and
// silently moving the layer/backdrop to the origin instead of failing validation.
test('m706 rect bounds: NaN left/top are rejected instead of coerced to 0; undefined still defaults to 0', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: { left: NaN, top: NaN, width: 10, height: 10 } }),
    RangeError,
  );
  assert.equal(pool.getStats().inUse, 0, 'rejected before FBO acquire');
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);

  const legacy = comp.beginGroup({ opacity: 1, bounds: { left: 5, top: 6, width: 10, height: 20 } });
  assert.deepEqual(legacy.rect, { x: 5, y: 6, width: 10, height: 20 });
  comp.endGroup(legacy);
  const fallback = comp.beginGroup({ opacity: 1, bounds: { left: undefined, top: undefined, width: 10, height: 10 } });
  assert.deepEqual(fallback.rect, { x: 0, y: 0, width: 10, height: 10 }, 'undefined left/top still defaults to 0');
  comp.endGroup(fallback);
  assert.equal(pool.getStats().inUse, 0);

  const nr = normalizeRect({ left: NaN, top: NaN, width: 10, height: 10 });
  assert.ok(Number.isNaN(nr[0]) && Number.isNaN(nr[1]), 'normalizeRect propagates NaN like {x:NaN} instead of zeroing');
  assert.deepEqual(normalizeRect({ left: 5, top: 6, width: 10, height: 20 }), [5, 6, 10, 20]);
  assert.throws(
    () => backdropFilterPassPlan({ rect: { left: NaN, top: NaN, width: 10, height: 10 }, viewportWidth: 100, viewportHeight: 100 }),
    RangeError,
  );
});

// G3: parseAngleDegrees only checked finite for numeric input; string angles could overflow to
// Infinity and produce an all-NaN hue-rotate matrix (amount tokens already rejected overflow).
test('m706 filters: hue-rotate string overflow fails closed instead of producing NaN matrices', () => {
  assert.throws(() => filterMatrixFor('hue-rotate', '1e309deg'), RangeError);
  assert.throws(() => filterMatrixFor('hue-rotate', '1e309rad'), RangeError);
  assert.throws(() => filterMatrixFor('hue-rotate', '-1e309turn'), RangeError);
  approxArray(filterMatrixFor('hue-rotate', '1e2deg').matrix, filterMatrixFor('hue-rotate', 100).matrix, 1e-12);
  approxArray(filterMatrixFor('hue-rotate', '0.5turn').matrix, filterMatrixFor('hue-rotate', 180).matrix, 1e-12);

  const parsed = parseCssFilter('hue-rotate(1e309deg) brightness(2)');
  assert.equal(parsed.supported, false);
  assert.ok(parsed.unsupported.includes('hue-rotate'));
  assert.equal(parsed.functions.some((fn) => fn.name === 'hue-rotate'), false, 'overflowing hue-rotate is not recorded as a valid function');
  assert.ok(parsed.warnings.length >= 1);
  assert.equal(Number.isFinite(parsed.hueRotateDeg), true);
  const state = buildFilterState('hue-rotate(1e309deg) brightness(2)');
  assert.equal(state.supported, false);
  assert.ok(state.unsupported.includes('hue-rotate'));
  assert.equal(state.steps.length, 1);
  assert.equal(state.steps[0].name, 'brightness');
});

// G4: custom blur executors returning a promise/thenable were counted as applied while the
// pass restored GL state before the async work ran; rejections escaped unhandled.
test('m706 backdrop pass: thenable blur executor fails closed with PASS_FAILED and no unhandled rejection', async () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({
    gl: env.gl,
    fboPool: pool,
    blur: async () => ({ passCount: 1 }),
  });
  assert.throws(
    () => pass.apply([ITEM], { throwOnError: false }),
    (err) => err.name === 'BackdropBlurPassError' && /thenable|synchronous/i.test(err.message),
    'backdrop pass always throws fail-closed and ignores error-return options',
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  assert.throws(
    () => pass.apply([ITEM]),
    (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED
      && /thenable|synchronous/i.test(err.message) && err.itemIndex === 0,
  );
  assert.equal(pool.getStats().inUse, 0);

  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const env2 = createMockGL();
    const pass2 = createBackdropBlurPass({
      gl: env2.gl,
      blur: () => ({
        then(_onFulfilled, onRejected) {
          onRejected(new Error('async blur boom'));
        },
      }),
    });
    assert.throws(
      () => pass2.apply([ITEM], { throwOnError: false }),
      (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED
        && /thenable|synchronous/i.test(err.message) && err.itemIndex === 0,
    );
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.deepEqual(unhandled, [], 'no rejected thenable may escape as an unhandled rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// G5: targetViewport accepted object form for region clamping but the raw object was passed
// through Array.from(...) -> [] to the blur composite, dropping the x/y offset.
test('m706 backdrop pass: object-form targetViewport reaches the composite viewport placement', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const target = makeTarget(env, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  for (const targetViewport of [{ x: 5, y: 6, width: 200, height: 150 }, [5, 6, 200, 150]]) {
    const res = pass.apply([ITEM], { targetFramebuffer: target.fb, targetViewport });
    assert.equal(res.ok, true);
    const last = res.items[0].result;
    assert.deepEqual(last.compositeViewport, [15, 96, 50, 50], `composite viewport for ${JSON.stringify(targetViewport)}`);
    assert.deepEqual(last.compositeQuadRect, [10, 10, 50, 50]);
    assert.equal(last.targetFramebuffer, target.fb);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.deepEqual(draw.viewport, [15, 96, 50, 50]);
    assert.equal(draw.framebuffer, target.fb);
  }
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

// G6: runBackdropPass accepts sourceBounds/sourceWidth/sourceHeight, but the backdrop wrapper
// and composite pipeline never forwarded them to the blur executor.
test('m706 backdrop pass: sourceBounds/sourceWidth/sourceHeight are forwarded by apply, composite() and pipeline', () => {
  const env = createMockGL();
  const seen = [];
  const pass = createBackdropBlurPass({
    gl: env.gl,
    blur: (opts) => { seen.push(opts); return { passCount: 0 }; },
  });
  const viaCall = pass.apply([ITEM], { sourceBounds: [0, 0, 128, 64], sourceWidth: 128, sourceHeight: 64 });
  assert.equal(viaCall.ok, true);
  assert.deepEqual(seen[0].sourceBounds, [0, 0, 128, 64]);
  assert.equal(seen[0].sourceWidth, 128);
  assert.equal(seen[0].sourceHeight, 64);

  pass.apply({ items: [ITEM], sourceWidth: 96, sourceHeight: 48 });
  assert.equal(seen[1].sourceWidth, 96);
  assert.equal(seen[1].sourceHeight, 48);
  assert.equal(seen[1].sourceBounds, undefined);

  pass.composite({ plan: { items: [ITEM] }, sourceBounds: [0, 0, 64, 32] });
  assert.deepEqual(seen[2].sourceBounds, [0, 0, 64, 32]);
  assert.equal(seen[2].sourceWidth, undefined);

  const pipeSeen = [];
  const pipeline = createCompositePipeline({
    gl: env.gl,
    blur: (opts) => { pipeSeen.push(opts); return { passCount: 0 }; },
  });
  pipeline.composite({
    plan: { items: [ITEM] },
    sourceBounds: [0, 0, 128, 64],
    sourceWidth: 128,
    sourceHeight: 64,
  });
  assert.deepEqual(pipeSeen[0].sourceBounds, [0, 0, 128, 64]);
  assert.equal(pipeSeen[0].sourceWidth, 128);
  assert.equal(pipeSeen[0].sourceHeight, 64);

  pipeline.composite(
    { plan: { items: [ITEM] } },
    { sourceBounds: [0, 0, 64, 32], sourceWidth: 64, sourceHeight: 32 },
  );
  assert.deepEqual(pipeSeen[1].sourceBounds, [0, 0, 64, 32]);
  assert.equal(pipeSeen[1].sourceWidth, 64);
  assert.equal(pipeSeen[1].sourceHeight, 32);
});

// G7: withTarget passed viewport values straight to gl.viewport: negative dimensions caused
// GL INVALID_VALUE errors, NaN/strings reached GL uncoerced.
test('m706 fbo-pool: withTarget validates/coerces viewport before touching GL and restores state', () => {
  const env = createMockGL();
  env.gl.viewport(3, 4, 500, 600);
  const sentinelDraw = env.createFramebuffer();
  const sentinelRead = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, sentinelDraw);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, sentinelRead);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const h = pool.acquire({ width: 32, height: 32 });

  for (const bad of [[0, 0, -5, 10], [NaN, 0, 10, 10], [0, 0, 10], { x: NaN, width: 10, height: 10 }, { width: 'abc', height: 10 }]) {
    assert.throws(() => pool.withTarget(h, () => {}, bad), RangeError, `rejects ${JSON.stringify(bad)}`);
  }
  assert.throws(() => pool.withTarget(h, () => {}, 'bad'), TypeError);
  assert.deepEqual(env.state.viewport, [3, 4, 500, 600], 'invalid viewports never reach gl.viewport');
  assert.equal(env.state.framebuffers.draw, sentinelDraw);
  assert.equal(env.state.framebuffers.read, sentinelRead);
  assert.deepEqual(env.errors, [], 'zero GL errors');

  let seen;
  pool.withTarget(h, () => { seen = env.state.viewport.slice(); }, { x: '10', y: '20', width: '50', height: '40' });
  assert.deepEqual(seen, [10, 20, 50, 40], 'object viewport numeric strings coerced');
  assert.deepEqual(env.state.viewport, [3, 4, 500, 600]);
  pool.withTarget(h, () => { seen = env.state.viewport.slice(); }, new Int32Array([1, 2, 30, 40]));
  assert.deepEqual(seen, [1, 2, 30, 40], 'typed-array viewport accepted');
  assert.deepEqual(env.state.viewport, [3, 4, 500, 600]);
  assert.deepEqual(env.errors, []);
  pool.release(h);
});

// G8 (M693 follow-up #2): release/withTarget after dispose reported "unknown or foreign FBO
// handle" instead of naming the actual cause.
test('m706 fbo-pool: release/withTarget after dispose report pool disposed; live pool still reports foreign handles', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 256, maxHeight: 256 });
  const h = pool.acquire({ width: 16, height: 16 });
  assert.throws(() => pool.release({}), /unknown or foreign/i);
  assert.throws(() => pool.withTarget({}, () => {}), /unknown or foreign/i);
  pool.dispose();
  assert.throws(() => pool.release(h), /pool has been disposed/i);
  assert.throws(() => pool.withTarget(h, () => {}), /pool has been disposed/i);
  assert.equal(pool.getStats().disposed, true);
  assert.deepEqual(env.errors, []);
});

// G9: runBackdropPass/backdropFilterPassPlan silently mapped unknown algorithm names to
// kawase while createBackdropBlurPass and computeBackdropBlurRegion reject them.
test('m706 blur: invalid algorithm fails closed in direct plan/run helpers; valid aliases still resolve', () => {
  const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 200 });
  env.gl.viewport(0, 0, 200, 200);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [10, 10, 50, 50], blurPx: 4, algorithm: 'bogus' }),
    RangeError,
  );
  assert.equal(env.state.drawHistory.length, 0, 'no draws before algorithm rejection');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.state.viewport, [0, 0, 200, 200]);
  assert.deepEqual(env.errors, []);

  assert.throws(
    () => backdropFilterPassPlan({ rect: [0, 0, 10, 10], viewportWidth: 100, viewportHeight: 100, algorithm: 'box-blur' }),
    RangeError,
  );
  const gaussian = backdropFilterPassPlan({
    rect: [0, 0, 10, 10], blurPx: 4, viewportWidth: 100, viewportHeight: 100, algorithm: ' GAUSSIAN ',
  });
  assert.deepEqual(gaussian.passes.map((p) => p.kind), ['copy', 'gaussianH', 'gaussianV']);
  const kawase = backdropFilterPassPlan({
    rect: [0, 0, 10, 10], blurPx: 4, viewportWidth: 100, viewportHeight: 100, algorithm: 'dual-kawase',
  });
  assert.deepEqual(kawase.passes.map((p) => p.kind), ['copy', 'down', 'down', 'up', 'up']);
});

// G10: computeBackdropBlurRegion turned invalid viewportWidth/Height (NaN, negative, text)
// into 0 via Number(), silently skipping viewport clamping.
test('m706 backdrop region: invalid viewport dimensions fail closed; zero and numeric strings still work', () => {
  for (const opts of [
    { viewportWidth: NaN, viewportHeight: 100 },
    { viewportWidth: 100, viewportHeight: -1 },
    { viewportWidth: 'abc', viewportHeight: 100 },
    { viewportWidth: 100, viewportHeight: Infinity },
  ]) {
    assert.throws(
      () => computeBackdropBlurRegion({ bounds: [10, 10, 50, 50], blur: 4 }, opts),
      (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
      `rejects ${JSON.stringify(opts)}`,
    );
  }
  const unclamped = computeBackdropBlurRegion({ bounds: [-10, -10, 50, 50], blur: 0 }, { viewportWidth: 0, viewportHeight: 0 });
  assert.deepEqual(unclamped.region, [-10, -10, 50, 50], 'zero dims keep no-clamp semantics');
  const clamped = computeBackdropBlurRegion({ bounds: [-10, -10, 50, 50], blur: 0 }, { viewportWidth: '100', viewportHeight: '100' });
  assert.deepEqual(clamped.region, [0, 0, 40, 40], 'numeric string dims clamp like numbers');
});

// G11: buildFilterMatrix's step-descriptor path skipped non-finite alpha/matrix/offset checks
// applied to the matrix-object path, and buildFilterState crashed on null options.
test('m706 filters: step descriptor rejects non-finite alpha/matrix/offset; null options behaves like defaults', () => {
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const baseStep = { name: 'brightness', value: 1, matrix: identity, offset: [0, 0, 0] };
  assert.throws(() => buildFilterMatrix({ steps: [baseStep], alpha: NaN }), RangeError);
  assert.throws(() => buildFilterMatrix({ steps: [baseStep], alpha: 'opaque' }), RangeError);
  assert.throws(() => buildFilterMatrix({ steps: [baseStep], alpha: Infinity }), RangeError);
  assert.throws(
    () => buildFilterMatrix({ steps: [{ ...baseStep, matrix: [1, 0, 0, 0, 1, 0, 0, 0, NaN] }], alpha: 1 }),
    RangeError,
  );
  assert.throws(
    () => buildFilterMatrix({ steps: [{ ...baseStep, offset: ['x', 0, 0] }], alpha: 1 }),
    RangeError,
  );

  const ok = buildFilterMatrix({ steps: [{ name: 'brightness', value: 1, matrix: identity }], alpha: '0.5' });
  assert.equal(ok.alpha, 0.5);
  assert.equal(ok.stepCount, 1);
  assert.deepEqual(ok.steps[0].offset, [0, 0, 0]);
  assert.deepEqual(ok.composed.matrix, identity);

  const source = buildFilterMatrix('brightness(2) contrast(0.5)');
  const roundTrip = buildFilterMatrix(source);
  assert.equal(roundTrip.stepCount, 2);
  assert.equal(roundTrip.alpha, 1);
  approxArray(
    applyFilterMatrix(roundTrip, [0.2, 0.4, 0.6]).slice(0, 3),
    applyFilterMatrix(source, [0.2, 0.4, 0.6]).slice(0, 3),
    1e-12,
    'descriptor round-trip applies identically',
  );

  const state = buildFilterState('brightness(2)', null);
  assert.equal(state.stepCount, 1);
  assert.equal(state.supported, true);
  assert.equal(state.steps[0].name, 'brightness');
  assert.equal(buildFilterState('opacity(0.5)', null).alpha, 0.5);
  const over = buildFilterState('brightness(1)'.repeat(9), null);
  assert.equal(over.truncated, true);
  assert.equal(over.supported, false);
  assert.ok(over.unsupported.includes('chain>8'));
  const overOff = buildFilterState('brightness(1)'.repeat(9), { enforceMaxOps: false });
  assert.equal(overOff.truncated, true);
  assert.equal(overOff.supported, true);
  assert.deepEqual(overOff.unsupported, []);
});

// G1 apply half (rev2-m706-r1 P2): runBackdropPass composite enabled BLEND but never set the
// blend equation and only called blendFuncSeparate, so the composite draw inherited the caller's
// FUNC_SUBTRACT equation on full GL and the caller's blend factors on partial contexts missing
// the Separate entry points.
test('m706 backdrop composite: forces FUNC_ADD equation and premult-over factors; restores caller state after', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  env.gl.blendEquationSeparate(GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [10, 10, 50, 50],
    blurPx: 2,
  });
  assert.equal(res.skipped, false);
  const compositeDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(compositeDraw.blendEquation, [GL.FUNC_ADD, GL.FUNC_ADD], 'composite draw uses FUNC_ADD, not the caller FUNC_SUBTRACT');
  assert.deepEqual(compositeDraw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.deepEqual(env.state.blendEquation, [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT], 'caller equation restored after the pass');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m706 backdrop composite: premult-over factors and FUNC_ADD applied via blendFunc/blendEquation fallbacks when Separate entry points are missing', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  env.state.blendFunc = [9, 9, 9, 9];
  env.state.blendEquation = [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT];
  delete env.gl.blendFuncSeparate;
  env.gl.blendEquationSeparate = undefined;
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [10, 10, 50, 50],
    blurPx: 2,
  });
  assert.equal(res.skipped, false);
  const compositeDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(compositeDraw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'blendFunc fallback applies premult-over factors (RGB + alpha mirror in mock)');
  assert.deepEqual(compositeDraw.blendEquation, [GL.FUNC_ADD, GL.FUNC_ADD], 'blendEquation fallback applies FUNC_ADD');
  assert.deepEqual(env.state.blendFunc, [9, 9, 9, 9], 'caller blend factors restored via fallback');
  assert.deepEqual(env.state.blendEquation, [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT], 'caller equation restored via fallback');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

// G12: nullable layer fields (name/order) defaulted on null, but phase:null threw INVALID_LAYER.
test('m706 pipeline: layer phase null defaults to after-blur; unknown phases still fail closed', () => {
  const env = createMockGL();
  const seen = [];
  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      name: 'null-phase',
      phase: null,
      run(ctx) {
        seen.push([ctx.phase, ctx.name]);
        return 'ok';
      },
    }],
  });
  assert.equal(pipeline.layers[0].phase, 'after-blur');
  const res = pipeline.composite({ plan: { items: [] } });
  assert.equal(res.ok, true);
  assert.deepEqual(seen, [['after-blur', 'null-phase']]);
  assert.equal(res.layers[0].result, 'ok');
  assert.throws(
    () => createCompositePipeline({ gl: env.gl, layers: [{ phase: 'sideways', run() {} }] }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_LAYER,
  );
});
