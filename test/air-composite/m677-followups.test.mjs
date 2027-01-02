import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createLayerCompositor,
  normalizeBlendHook,
} from '../../src/air-composite/group-layer.mjs';
import {
  createBackdropBlurPass,
  BACKDROP_BLUR_ERROR_CODES,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import {
  normalizeRadii,
  normalizeTintColor,
  backdropFilterPassPlan,
} from '../../src/air-composite/blur.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function approx(actual, expected, eps = 1e-6) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `expected ${actual} ~= ${expected}`);
}

function setupComp(compOpts = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...compOpts });
  return { env, pool, comp };
}

test('m677 fbo-pool: createFramebuffer/createTexture returning null fails closed and cleans partials', () => {
  const env = createMockGL();
  const callerFb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, callerFb);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, callerFb);
  env.clearCalls();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });

  const origCreateFb = env.gl.createFramebuffer;
  env.gl.createFramebuffer = () => null;
  assert.throws(() => pool.acquire({ width: 32, height: 32 }), /createFramebuffer.*null/);
  env.gl.createFramebuffer = origCreateFb;
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().totalBytes, 0);
  assert.equal(env.state.textures.size, 0, 'no texture leaked when framebuffer creation returns null');
  assert.equal(env.state.framebuffersCreated.size, 1, 'only the caller framebuffer exists');
  assert.equal(env.state.framebuffers.draw, callerFb, 'caller DRAW binding preserved');
  assert.equal(env.state.framebuffers.read, callerFb, 'caller READ binding preserved');
  assert.deepEqual(env.errors, [], 'null framebuffer never reaches GL binding/attachment calls');

  const origCreateTex = env.gl.createTexture;
  env.gl.createTexture = () => null;
  assert.throws(() => pool.acquire({ width: 32, height: 32 }), /createTexture.*null/);
  env.gl.createTexture = origCreateTex;
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.textures.size, 0);
  assert.equal(env.state.framebuffersCreated.size, 1, 'partial framebuffer deleted');
  assert.equal(env.state.framebuffers.draw, callerFb);

  const h = pool.acquire({ width: 32, height: 32 });
  assert.ok(h.framebuffer && h.texture);
  pool.release(h);
  assert.equal(pool.getStats().inUse, 0);
});

test('m677 fbo-pool: needDepth:true never returns a slot lacking a renderbuffer depth-stencil attachment', () => {
  const env = createMockGL();
  const callerRb = env.gl.createRenderbuffer();
  env.gl.bindRenderbuffer(env.gl.RENDERBUFFER, callerRb);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });

  const origCreateRb = env.gl.createRenderbuffer;
  env.gl.createRenderbuffer = () => null;
  assert.throws(() => pool.acquire({ width: 32, height: 32, needDepth: true }), /renderbuffer/i);
  env.gl.createRenderbuffer = origCreateRb;
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().totalBytes, 0);
  assert.equal(env.state.framebuffersCreated.size, 0, 'framebuffer cleaned up on failed renderbuffer allocation');
  assert.equal(env.state.textures.size, 0, 'texture cleaned up');
  assert.equal(env.state.renderbuffers.size, 1, 'only caller renderbuffer remains');
  assert.equal(env.state.renderbuffer, callerRb, 'caller RENDERBUFFER binding restored');

  const origStorage = env.gl.renderbufferStorage;
  env.gl.renderbufferStorage = undefined;
  assert.throws(() => pool.acquire({ width: 32, height: 32, needDepth: true }), /renderbuffer/i);
  env.gl.renderbufferStorage = origStorage;
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(env.state.renderbuffers.size, 1);
  assert.equal(env.state.framebuffersCreated.size, 0);

  const ok = pool.acquire({ width: 32, height: 32, needDepth: true });
  assert.equal(ok.depthStencil, true);
  assert.equal(ok.framebuffer.renderbuffers.size, 1);
  assert.equal(pool.getStats().totalBytes, 32 * 32 * 8);
  pool.release(ok);
});

test('m677 blend hook: equationSeparate rejects null entries; valid split equations reach blendEquationSeparate', () => {
  const { env, pool, comp } = setupComp();
  for (const bad of [
    [undefined, 'FUNC_SUBTRACT'],
    ['FUNC_ADD', null],
    [null, null],
  ]) {
    assert.throws(
      () => normalizeBlendHook(env.gl, { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equationSeparate: bad }),
      TypeError,
    );
    assert.throws(
      () => comp.beginGroup({
        opacity: 1,
        bounds: [0, 0, 20, 20],
        blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equationSeparate: bad },
      }),
      TypeError,
    );
  }
  assert.equal(pool.getStats().allocated, 0, 'invalid equationSeparate rejected before FBO acquire');

  const hook = normalizeBlendHook(env.gl, {
    factors: ['ONE', 'ZERO', 'ONE', 'ZERO'],
    equationSeparate: ['FUNC_ADD', 'FUNC_SUBTRACT'],
  });
  assert.equal(hook.equation, GL.FUNC_ADD);
  assert.equal(hook.equationAlpha, GL.FUNC_SUBTRACT);
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 20, 20],
    blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equationSeparate: ['FUNC_ADD', 'FUNC_SUBTRACT'] },
  });
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(draw.blendEquation, [GL.FUNC_ADD, GL.FUNC_SUBTRACT]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m677 group cleanup: needDepth null defaults to true; clearColor validated pre-acquire and coerced to numbers', () => {
  const { env, pool, comp } = setupComp();
  env.gl.clearColor(0.1, 0.2, 0.3, 1);

  const hd = comp.beginGroup({ opacity: 1, bounds: [0, 0, 20, 20], needDepth: null });
  assert.equal(hd.fboHandle.depthStencil, true, 'needDepth null keeps default true');
  comp.endGroup(hd);

  const hn = comp.beginGroup({ opacity: 1, bounds: [0, 0, 20, 20], needDepth: false });
  assert.equal(hn.fboHandle.depthStencil, false, 'explicit needDepth false still honored');
  comp.endGroup(hn);

  const hc = comp.beginGroup({ opacity: 1, bounds: [0, 0, 20, 20], clearColor: ['0.5', 0, 0, 1] });
  assert.deepEqual(env.state.clearColor, [0.5, 0, 0, 1]);
  assert.equal(typeof env.state.clearColor[0], 'number');
  comp.endGroup(hc);
  assert.deepEqual(env.state.clearColor, [0.1, 0.2, 0.3, 1]);

  const allocBefore = pool.getStats().allocationCount;
  for (const [badOpts, ctor] of [
    [{ clearColor: false }, TypeError],
    [{ clearColor: [0, 0, 0, NaN], clear: false }, RangeError],
    [{ clearColor: 'red', clear: false }, TypeError],
  ]) {
    assert.throws(
      () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 20, 20], ...badOpts }),
      (err) => err instanceof ctor && !(err instanceof (ctor === TypeError ? RangeError : TypeError)),
    );
    assert.equal(pool.getStats().allocationCount, allocBefore, 'bad clearColor rejected before pool acquire');
    assert.equal(pool.getStats().inUse, 0);
    assert.equal(comp.getStackDepth(), 0);
    assert.deepEqual(env.state.clearColor, [0.1, 0.2, 0.3, 1]);
  }
});

test('m677 group cleanup: opacity-0 skipped params carry full drawn params shape without drawing or calling draw hooks', () => {
  const { env, pool, comp } = setupComp();
  const p1 = comp.endGroup(comp.beginGroup({ opacity: 1, bounds: [5, 6, 40, 30], radii: [4, 4, 4, 4] }));
  const drawCallsAfterP1 = env.state.drawHistory.length;
  const p0 = comp.endGroup(comp.beginGroup({ opacity: 0, bounds: [5, 6, 40, 30], radii: [4, 4, 4, 4] }));

  for (const key of Object.keys(p1)) {
    assert.ok(key in p0, `skipped params must include drawn key '${key}'`);
  }
  assert.equal(p0.skipped, true);
  assert.equal(p0.opacity, 0);
  assert.equal(p0.alpha, 0);
  assert.deepEqual(p0.rect, p1.rect);
  assert.deepEqual(p0.uvRect, p1.uvRect);
  assert.deepEqual(p0.quadMatrix, p1.quadMatrix);
  assert.deepEqual(p0.drawViewport, p1.drawViewport);
  assert.equal(p0.framebuffer, p1.framebuffer);
  assert.equal(env.state.drawHistory.length, drawCallsAfterP1, 'opacity-0 group issues no GL draw');
  assert.equal(comp.getStats().skippedDraws, 1);
  assert.equal(comp.getStats().compositeDraws, 1);
  assert.equal(pool.getStats().inUse, 0);

  const rendererCalls = [];
  const endCalls = [];
  const { comp: compR, pool: poolR } = setupComp({
    renderer: {
      compositeLayer(params) { rendererCalls.push(params); },
      onEndGroup(entry) { endCalls.push(entry.groupId); },
    },
  });
  const rp1 = compR.endGroup(compR.beginGroup({ opacity: 1, bounds: [5, 6, 40, 30] }));
  const rp0 = compR.endGroup(compR.beginGroup({ opacity: 0, bounds: [5, 6, 40, 30] }));
  assert.equal(rendererCalls.length, 1, 'renderer draw hook not called for opacity-0 group');
  assert.equal(endCalls.length, 2, 'onEndGroup still fires for both groups');
  for (const key of Object.keys(rp1)) {
    assert.ok(key in rp0, `renderer skipped params include '${key}'`);
  }
  assert.equal(rp0.skipped, true);
  assert.equal(poolR.getStats().inUse, 0);
});

test('m677 backdrop tintColor: hex strings and {r,g,b,a} objects reach u_tintColor; invalid tint fails closed', () => {
  const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
  env.gl.viewport(0, 0, 200, 150);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, tintColor: '#ff000080' });
  const item = { kind: 8, bounds: [10, 10, 40, 40], blur: 4, radius: 2, opacity: 1 };

  const r1 = pass.apply([item]);
  assert.equal(r1.ok, true);
  const compProg = pass.apply;
  assert.equal(typeof compProg, 'function');
  const draws1 = env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_tintColor);
  assert.equal(draws1.length, 1);
  const t1 = draws1[0].uniforms.u_tintColor;
  approx(t1[0], 1);
  approx(t1[1], 0);
  approx(t1[2], 0);
  approx(t1[3], 128 / 255);

  pass.apply([item], { tintColor: { r: 0, g: 1, b: 0, a: 0.5 } });
  const draws2 = env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_tintColor);
  const t2 = draws2[1].uniforms.u_tintColor;
  approx(t2[0], 0);
  approx(t2[1], 1);
  approx(t2[2], 0);
  approx(t2[3], 0.5);

  const arr = normalizeTintColor([255, 0, 0, 0.5]);
  approx(arr[0], 1);
  approx(arr[3], 0.5);
  assert.deepEqual(normalizeTintColor([0.2, 0.4, 0.6, 0.5]), [0.2, 0.4, 0.6, 0.5]);
  assert.deepEqual(normalizeTintColor(null), [0, 0, 0, 0]);

  assert.throws(
    () => createBackdropBlurPass({ gl: env.gl, tintColor: 'not-a-color' }),
    (err) => err.name === 'BackdropBlurPassError' && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
  );
  const drawsBefore = env.state.drawHistory.length;
  assert.throws(
    () => pass.apply([item], { tintColor: 'not-a-color' }),
    (err) => {
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.equal(err.code, BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS);
      assert.ok(err instanceof TypeError);
      assert.ok(err.cause instanceof TypeError);
      assert.match(err.cause.message, /normalizeTintColor: unsupported color string 'not-a-color'/);
      return true;
    },
  );
  assert.equal(env.state.drawHistory.length, drawsBefore, 'invalid tintColor fails before any draw');
  assert.equal(pool.getStats().inUse, 0);

  const rNullTint = pass.apply([item], { tintColor: null });
  assert.equal(rNullTint.ok, true, 'per-call tintColor:null still falls back to factory tint');
});

test('m677 radii follow-up (M667 GAP-F): normalizeRadii expands CSS 2/3-value arrays; parseRadii strict on short arrays', () => {
  assert.deepEqual(normalizeRadii([8], 100, 100), [8, 8, 8, 8]);
  assert.deepEqual(normalizeRadii([8, 4], 100, 100), [8, 4, 8, 4]);
  assert.deepEqual(normalizeRadii([8, 4, 2], 100, 100), [8, 4, 2, 4]);
  assert.deepEqual(normalizeRadii([8, 4, 2, 6], 100, 100), [8, 4, 2, 6]);
  assert.deepEqual(normalizeRadii([200, 200], 100, 50), [25, 25, 25, 25]);
  assert.deepEqual(normalizeRadii(7, 100, 100), [7, 7, 7, 7]);
  assert.deepEqual(normalizeRadii(undefined, 100, 100), [0, 0, 0, 0]);

  const plan = backdropFilterPassPlan({
    rect: [0, 0, 100, 50],
    radius: [12, 6],
    blurPx: 4,
    viewportWidth: 200,
    viewportHeight: 100,
  });
  assert.deepEqual(plan.radii, [12, 6, 12, 6]);

  const { comp } = setupComp();
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 100, 50], radii: [12, 6] });
  const params = comp.endGroup(h);
  assert.deepEqual(params.radii, [12, 6, 12, 6]);

  const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
  env.gl.viewport(0, 0, 200, 150);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  for (const badRadius of [[NaN, 5], [8, Infinity], [NaN], [NaN, 5, 2], [1, 2, NaN, 4]]) {
    const drawsBeforeBad = env.state.drawHistory.length;
    assert.throws(
      () => pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 2, radius: badRadius }]),
      (err) => {
        assert.equal(err.name, 'BackdropBlurPassError');
        assert.equal(err.code, BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM);
        assert.ok(err instanceof RangeError);
        return true;
      },
      `radius ${String(badRadius)} must fail closed`,
    );
    assert.equal(env.state.drawHistory.length, drawsBeforeBad, 'invalid radius fails before any draw');
  }
  assert.equal(pool.getStats().inUse, 0);

  const r2 = pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 2, radius: [10, 5] }]);
  assert.deepEqual(r2.items[0].radius, [10, 5, 10, 5]);
  const r3 = pass.apply([{ kind: 8, bounds: [10, 10, 40, 40], blur: 2, radius: [10, 5, 2] }]);
  assert.deepEqual(r3.items[0].radius, [10, 5, 2, 5]);
});
