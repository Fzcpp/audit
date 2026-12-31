import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const {
  createLayerCompositor,
  GROUP_LAYER_MAX_DIMENSION,
  GROUP_LAYER_EXTENT_ERROR_CODE,
  shadowOutsetFor,
  filterBlurOutset,
} = await import(srcModuleUrl('group-layer.mjs'));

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

let priorValueCoreProvider = null;
before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// M1477: group-layer exact FBO content size (blueprint §4.3) and overflow
// fail-fast (blueprint §4.5). Pure Node mock GL; no browser.

function setup(options = {}) {
  const viewportWidth = options.viewportWidth || 800;
  const viewportHeight = options.viewportHeight || 600;
  const env = createMockGL({ defaultViewportWidth: viewportWidth, defaultViewportHeight: viewportHeight });
  if (options.glMaxTextureSize !== undefined) {
    const origGetParameter = env.gl.getParameter.bind(env.gl);
    env.gl.getParameter = (pname) => (
      pname === GL.MAX_TEXTURE_SIZE ? options.glMaxTextureSize : origGetParameter(pname)
    );
  }
  const pool = createFboPool({
    gl: env.gl,
    maxWidth: options.poolMaxWidth !== undefined ? options.poolMaxWidth : 2048,
    maxHeight: options.poolMaxHeight !== undefined ? options.poolMaxHeight : 2048,
    bucketSize: options.bucketSize !== undefined ? options.bucketSize : 32,
  });
  const compOptions = { viewport: [0, 0, viewportWidth, viewportHeight] };
  for (const key of ['dpr', 'clampToViewport']) {
    if (options[key] !== undefined) compOptions[key] = options[key];
  }
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...compOptions });
  const acquires = [];
  const origAcquire = pool.acquire.bind(pool);
  pool.acquire = (req) => {
    acquires.push({ ...req });
    return origAcquire(req);
  };
  return { env, pool, comp, acquires };
}

function isExtentError(expected) {
  return (err) => {
    assert.ok(err instanceof RenderContractError, `expected RenderContractError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
    assert.equal(err.code, GROUP_LAYER_EXTENT_ERROR_CODE);
    assert.equal(err.code, 'FBO_EXTENT_EXCEEDS_LIMIT');
    assert.equal(err.contractCode, 'RENDER_CONTRACT_INVALID');
    assert.ok(err.context && typeof err.context === 'object', 'structured context present');
    for (const key of ['requiredWidth', 'requiredHeight', 'maxWidth', 'maxHeight', 'contentRect']) {
      assert.ok(key in err.context, `context.${key} present`);
    }
    assert.ok(err.errors.length >= 1, 'RenderContractError.errors carries structured violation');
    assert.equal(err.errors[0].field, 'group.layerExtent');
    if (expected) expected(err);
    return true;
  };
}

test('m1477 (1a): over-limit drop-shadow halo throws RenderContractError FBO_EXTENT_EXCEEDS_LIMIT before any pool acquire', () => {
  const { env, pool, comp, acquires } = setup({ poolMaxWidth: 1024, poolMaxHeight: 1024 });
  const before = {
    framebuffer: env.state.framebuffers.draw,
    viewport: env.state.viewport.slice(),
    clearColor: env.state.clearColor.slice(),
  };
  const bounds = [100, 50, 100, 100];
  const reach = shadowOutsetFor({ offsetX: 2000, offsetY: 1500, blur: 50 });
  assert.equal(reach, 2575, 'reach = hypot(2000,1500) + 1.5*50');
  const required = 100 + 2 * reach;
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds,
      children: [{ bounds, filter: 'drop-shadow(2000px 1500px 50px black)' }],
    }),
    isExtentError((err) => {
      assert.equal(err.context.requiredWidth, required);
      assert.equal(err.context.requiredHeight, required);
      assert.equal(err.context.maxWidth, 1024);
      assert.equal(err.context.maxHeight, 1024);
      assert.deepEqual(err.context.contentRect, {
        x: 100 - reach, y: 50 - reach, width: required, height: required,
      });
      assert.equal(err.requiredWidth, required);
      assert.equal(err.requiredHeight, required);
      assert.equal(err.maxWidth, 1024);
      assert.equal(err.maxHeight, 1024);
    }),
  );
  assert.equal(acquires.length, 0, 'pool.acquire NEVER called for over-limit extent');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().allocated, 0, 'no bucket allocated');
  assert.equal(env.state.framebuffers.draw, before.framebuffer, 'caller framebuffer untouched');
  assert.deepEqual(env.state.viewport, before.viewport, 'caller viewport untouched');
  assert.deepEqual(env.state.clearColor, before.clearColor, 'caller clearColor untouched');
  assert.deepEqual(env.errors, []);
});

test('m1477 (1b): gl.MAX_TEXTURE_SIZE limits the effective extent (drop-shadow and blur fail fast, zero acquires)', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 4096, poolMaxHeight: 4096, glMaxTextureSize: 512,
  });
  const bounds = [100, 50, 100, 100];
  // drop-shadow(600px 0 0 black): reach 600 -> 100 + 1200 = 1300 > 512.
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds, children: [{ bounds, filter: 'drop-shadow(600px 0 0 black)' }] }),
    isExtentError((err) => {
      assert.equal(err.context.maxWidth, 512);
      assert.equal(err.context.maxHeight, 512);
      assert.equal(err.context.requiredWidth, 1300);
      assert.equal(err.context.requiredHeight, 1300);
      assert.equal(err.context.contentRect.width, 1300);
    }),
  );
  // blur(1000px): reach 1.5*1000=1500 -> 100 + 3000 = 3100 > 512.
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds, children: [{ bounds, filter: 'blur(1000px)' }] }),
    isExtentError((err) => {
      assert.equal(err.context.requiredWidth, 3100);
      assert.equal(err.context.requiredHeight, 3100);
      assert.equal(err.context.maxWidth, 512);
    }),
  );
  assert.equal(acquires.length, 0, 'pool.acquire never called');
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);

  // Within the 512 gl cap the same halo renders (no clamp, exact acquire).
  const ok = comp.beginGroup({
    opacity: 1,
    bounds: [100, 50, 100, 100],
    children: [{ bounds: [100, 50, 100, 100], filter: 'drop-shadow(100px 0 0 black)' }],
  });
  // reach 100 -> [0,-50,300,300]
  assert.deepEqual(ok.layerRect, { x: 0, y: -50, width: 300, height: 300 });
  comp.endGroup(ok);
  assert.equal(acquires.length, 1);
  assert.equal(acquires[0].width, 300);
  assert.equal(acquires[0].height, 300);
  assert.equal(acquires[0].contentW, 300);
  assert.equal(acquires[0].contentH, 300);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (1c): effective limit min includes GROUP_LAYER_MAX_DIMENSION domain ceiling when pool and gl are larger', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 65536, poolMaxHeight: 65536, glMaxTextureSize: 65536,
  });
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [100, 50, 80, 40], filter: 'blur(1e9px)' }),
    isExtentError((err) => {
      assert.equal(err.context.maxWidth, GROUP_LAYER_MAX_DIMENSION);
      assert.equal(err.context.maxHeight, GROUP_LAYER_MAX_DIMENSION);
      assert.ok(err.context.requiredWidth > GROUP_LAYER_MAX_DIMENSION);
      assert.ok(err.context.requiredHeight > GROUP_LAYER_MAX_DIMENSION);
    }),
  );
  assert.equal(acquires.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (1d): explicit over-limit extent fails fast with RenderContractError and zero acquires', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 1024, poolMaxHeight: 1024, clampToViewport: false,
  });
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 100, 100], extent: [0, 0, 2000, 100] }),
    isExtentError((err) => {
      assert.equal(err.context.requiredWidth, 2000);
      assert.equal(err.context.requiredHeight, 100);
      assert.equal(err.context.maxWidth, 1024);
      assert.equal(err.context.maxHeight, 1024);
      assert.deepEqual(err.context.contentRect, { x: 0, y: 0, width: 2000, height: 100 });
    }),
  );
  assert.equal(acquires.length, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (1e): non-finite bounds and invalid dpr fail closed before any pool acquire; hostile Infinity shadow reads as zero outset', () => {
  const { env, pool, comp, acquires } = setup({ poolMaxWidth: 1024, poolMaxHeight: 1024 });
  assert.throws(() => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, Infinity, 40] }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 100, 100], dpr: 0 }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 100, 100], dpr: Number.NaN }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 100, 100], dpr: Infinity }), RangeError);
  assert.throws(() => setup({ dpr: -2 }), RangeError);
  assert.equal(acquires.length, 0, 'hostile geometry/dpr never reaches pool acquire');
  assert.equal(comp.getStackDepth(), 0);

  const ok = comp.beginGroup({
    opacity: 0.5,
    bounds: [10, 10, 120, 40],
    children: [{ bounds: [10, 10, 120, 40], boxShadow: { offsetX: Infinity, offsetY: 0, blur: 10 } }],
  });
  assert.deepEqual(ok.layerRect, { x: 10, y: 10, width: 120, height: 40 });
  assert.equal(ok.contentW, 120);
  assert.equal(ok.contentH, 40);
  comp.endGroup(ok);
  assert.equal(acquires.length, 1);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (2a): legal extent uses exact contentW=ceil(R.w*dpr)/contentH=ceil(R.h*dpr) at fractional dpr and explicit contentRect UVs', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 2048, poolMaxHeight: 2048, dpr: 1.25,
    viewportWidth: 800, viewportHeight: 600,
  });
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [10.2, 20.3, 100.3, 60.7],
    needDepth: false,
  });
  // computeTargetRect: x=floor(10.2)=10, y=floor(20.3)=20,
  // x1=ceil(10.2+100.3)=ceil(110.5)=111 -> width=101;
  // y1=ceil(20.3+60.7)=ceil(81)=81 -> height=61.
  assert.deepEqual(h.layerRect, { x: 10, y: 20, width: 101, height: 61 });
  // Exact device-pixel content size: ceil(101*1.25)=ceil(126.25)=127, ceil(61*1.25)=ceil(76.25)=77.
  assert.equal(h.contentW, 127);
  assert.equal(h.contentH, 77);
  assert.equal(h.contentW, Math.ceil(101 * 1.25));
  assert.equal(h.contentH, Math.ceil(61 * 1.25));
  assert.notEqual(h.contentW, 101, 'contentW is device pixels, not CSS width');
  assert.notEqual(h.contentW, 101 * 1.25, 'ceil matters: 126.25 -> 127');
  assert.equal(h.contentH, 77, 'ceil matters: 76.25 -> 77');
  assert.deepEqual(acquires, [{ width: 127, height: 77, contentW: 127, contentH: 77, needDepth: false }]);
  // 32px bucket granularity: 128 x 96; padding = 1px right, 19px top.
  assert.equal(h.fboHandle.width, 128);
  assert.equal(h.fboHandle.height, 96);
  assert.equal(h.width, 128);
  assert.equal(h.height, 96);
  const expectedRect = [0, 0, 127 / 128, 77 / 96];
  assert.deepEqual(h.contentRect, expectedRect, 'explicit contentRect UV fields from contentW/H, not bucket dims');
  // Capture viewport is logical CSS viewport scaled by dpr: [-10,-519,800,600]*1.25.
  assert.deepEqual(h.layerViewport, [-10, -519, 800, 600]);
  assert.deepEqual(env.state.viewport, [-12.5, -648.75, 1000, 750]);

  const params = comp.endGroup(h);
  assert.equal(params.contentW, 127);
  assert.equal(params.contentH, 77);
  assert.deepEqual(params.contentRect, expectedRect);
  assert.deepEqual(params.uvRect, expectedRect);
  assert.equal(params.layerWidth, 128);
  assert.equal(params.layerHeight, 96);
  assert.equal(params.dpr, 1.25);
  const draw = env.lastDraw();
  approxArray(draw.uniforms.u_uvRect, expectedRect, 1e-12, 'u_uvRect explicit contentRect');
  assert.ok(draw.uniforms.u_uvRect[2] < 1 && draw.uniforms.u_uvRect[3] < 1, 'bucket padding excluded from UVs');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (2b): per-group dpr=2 exact content size and 1000x900 content on 1024x928 bucket maps UV to 1000/1024 x 900/928', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 2048, poolMaxHeight: 2048, viewportWidth: 800, viewportHeight: 600,
  });
  const h2 = comp.beginGroup({
    opacity: 0.5, bounds: [10.2, 20.3, 100.3, 50.2], dpr: 2, needDepth: false,
  });
  assert.deepEqual(h2.layerRect, { x: 10, y: 20, width: 101, height: 51 });
  assert.equal(h2.contentW, 202);
  assert.equal(h2.contentH, 102);
  assert.equal(h2.fboHandle.width, 224, 'ceil(202/32)*32');
  assert.equal(h2.fboHandle.height, 128, 'ceil(102/32)*32');
  assert.deepEqual(h2.contentRect, [0, 0, 202 / 224, 102 / 128]);
  assert.deepEqual(acquires[0], { width: 202, height: 102, contentW: 202, contentH: 102, needDepth: false });
  comp.endGroup(h2);

  const big = setup({ poolMaxWidth: 4096, poolMaxHeight: 4096, viewportWidth: 1600, viewportHeight: 1200 });
  const h = big.comp.beginGroup({ opacity: 0.5, bounds: [20, 30, 1000, 900], needDepth: false });
  assert.equal(h.fboHandle.width, 1024, '32px bucket for 1000');
  assert.equal(h.fboHandle.height, 928, '32px bucket for 900');
  assert.equal(h.contentW, 1000);
  assert.equal(h.contentH, 900);
  const params = big.comp.endGroup(h);
  approxArray(params.contentRect, [0, 0, 1000 / 1024, 900 / 928], 1e-12, 'explicit contentRect [0,0,contentW/allocW,contentH/allocH]');
  approxArray(params.uvRect, [0, 0, 1000 / 1024, 900 / 928], 1e-12, 'uvRect = contentRect, never bucket stretched onto content');
  assert.notEqual(params.uvRect[2], 1);
  assert.notEqual(params.uvRect[3], 1);
  assert.equal(params.uvRect[2] * h.fboHandle.width, 1000, 'u=1 samples texel 1000 exactly');
  assert.equal(params.uvRect[3] * h.fboHandle.height, 900, 'v=1 samples texel 900 exactly');
  const draw = big.env.lastDraw();
  approxArray(draw.uniforms.u_uvRect, [0, 0, 1000 / 1024, 900 / 928], 1e-12, 'shader u_uvRect samples content 1:1');
  assert.equal(big.pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  assert.deepEqual(big.env.errors, []);
});

test('m1477 (3a): reused 32px bucket FBO is cleared full-bucket to transparent on acquire so stale padding cannot leak', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 2048, poolMaxHeight: 2048, viewportWidth: 1600, viewportHeight: 1200,
  });
  const spec = { opacity: 0.5, bounds: [20, 30, 1000, 900], needDepth: false };
  const a = comp.beginGroup(spec);
  assert.equal(a.fboHandle.width, 1024);
  assert.equal(a.fboHandle.height, 928);
  assert.equal(a.cleared, true);
  assert.equal(a.paddingCleared, true);
  comp.endGroup(a);

  env.state.clearHistory.length = 0;
  const b = comp.beginGroup(spec);
  assert.equal(b.slotId, a.slotId, 'same 32px bucket slot reused');
  assert.equal(b.fboHandle.framebuffer, a.fboHandle.framebuffer);
  const clears = env.state.clearHistory.filter((rec) => rec.framebuffer === b.framebuffer);
  assert.equal(clears.length, 1, 'one full-bucket clear on acquire');
  const rec = clears[0];
  assert.equal(rec.scissorTest, false, 'scissor disabled: clear covers whole attachment including padding');
  assert.deepEqual(rec.clearColor, [0, 0, 0, 0], 'padding cleared to transparent black');
  assert.ok((rec.mask & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
  assert.equal(b.cleared, true);
  assert.equal(b.paddingCleared, true);
  comp.endGroup(b);
  assert.equal(acquires.length, 2);
  assert.equal(pool.getStats().allocated, 1, 'single bucket slot reused');
  assert.equal(pool.getStats().reuseCount, 1);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (3b): clear:false still scissor-clears bucket padding strips to transparent before drawing', () => {
  const { env, pool, comp } = setup({
    poolMaxWidth: 2048, poolMaxHeight: 2048, viewportWidth: 1600, viewportHeight: 1200,
  });
  const spec = { opacity: 0.5, bounds: [20, 30, 1000, 900], needDepth: false };
  const a = comp.beginGroup(spec);
  comp.endGroup(a);

  const clears = [];
  const gl = env.gl;
  const origScissor = gl.scissor.bind(gl);
  const origClear = gl.clear.bind(gl);
  gl.clear = (mask) => {
    clears.push({
      box: env.state.scissorBox.slice(),
      scissorTest: gl.isEnabled(GL.SCISSOR_TEST),
      clearColor: env.state.clearColor.slice(),
      mask,
      framebuffer: env.state.framebuffers.draw,
    });
    return origClear(mask);
  };
  const b = comp.beginGroup({ ...spec, clear: false });
  gl.clear = origClear;
  gl.scissor = origScissor;
  assert.equal(b.slotId, a.slotId, 'same 32px bucket slot reused');
  assert.equal(b.cleared, false, 'caller opted out of clearing the content region');
  assert.equal(b.paddingCleared, true, 'padding is always cleared');
  // Bucket 1024x928, content 1000x900 -> right strip [1000,1024)x[0,928],
  // top strip [0,1000)x[900,928] (bottom-up GL texel coordinates).
  assert.equal(clears.length, 2, 'right and top padding strips cleared');
  for (const rec of clears) {
    assert.equal(rec.framebuffer, b.framebuffer);
    assert.equal(rec.scissorTest, true, 'padding clear is scissor-limited');
    assert.deepEqual(rec.clearColor, [0, 0, 0, 0], 'padding clear color transparent black');
    assert.ok((rec.mask & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
  }
  assert.deepEqual(clears[0].box, [1000, 0, 24, 928], 'right padding strip covers x [1000,1024)');
  assert.deepEqual(clears[1].box, [0, 900, 1000, 28], 'top padding strip covers y [900,928)');
  // Neither strip touches the content region [0,1000)x[0,900).
  for (const rec of clears) {
    const [x, y, w, h] = rec.box;
    const overlapsContent = x < 1000 && x + w > 0 && y < 900 && y + h > 0;
    assert.equal(overlapsContent, false, `padding strip ${JSON.stringify(rec.box)} does not clear content region`);
  }
  comp.endGroup(b);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (4): positive drop-shadow halo keeps both +x/+y shadow edges and -x/-y margin with consistent contentOffsetPx/quadSizePx', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 2048, poolMaxHeight: 2048, viewportWidth: 800, viewportHeight: 600,
  });
  const bounds = [100, 50, 100, 100];
  const shadow = 'drop-shadow(40px 30px 12px rgba(0,0,0,0.5))';
  const reach = shadowOutsetFor({ offsetX: 40, offsetY: 30, blur: 12 });
  assert.equal(reach, 68, 'reach = hypot(40,30)=50 + 1.5*12=18');
  const h = comp.beginGroup({ opacity: 0.5, bounds, children: [{ bounds, filter: shadow }] });
  assert.deepEqual(h.layerRect, { x: 32, y: -18, width: 236, height: 236 });
  assert.deepEqual(h.contentOffsetPx, [68, 68]);
  assert.deepEqual(h.quadSizePx, [236, 236]);
  assert.equal(h.contentW, 236);
  assert.equal(h.contentH, 236);
  assert.deepEqual(acquires[0], { width: 236, height: 236, contentW: 236, contentH: 236, needDepth: true });
  assert.equal(h.fboHandle.width, 256, '32px bucket for 236');
  assert.equal(h.fboHandle.height, 256);

  const spread = filterBlurOutset(12);
  assert.equal(spread, 18, '3*sigma = 3*(12/2)');
  // Directional shadow silhouette: box shifted by (+40,+30) + blur spread 18.
  const shadowX1 = bounds[0] + 40 + bounds[2] + spread; // 258
  const shadowY1 = bounds[1] + 30 + bounds[3] + spread; // 198
  const layerX0 = h.layerRect.x;
  const layerY0 = h.layerRect.y;
  const layerX1 = layerX0 + h.layerRect.width;
  const layerY1 = layerY0 + h.layerRect.height;
  assert.ok(layerX1 >= shadowX1, `right shadow edge ${shadowX1} inside layer right ${layerX1}`);
  assert.ok(layerY1 >= shadowY1, `bottom shadow edge ${shadowY1} inside layer bottom ${layerY1}`);
  assert.ok(layerX0 <= bounds[0] && layerY0 <= bounds[1], 'left/top margin present');
  assert.equal(layerX1 - shadowX1, 10, 'positive-direction right shadow edge + blur margin kept');
  assert.equal(layerY1 - shadowY1, 20, 'positive-direction bottom shadow edge + blur margin kept');
  // contentOffsetPx/quadSizePx consistency: content sits at offset inside layer, quad spans layer.
  assert.deepEqual([h.rect.x - h.contentOffsetPx[0], h.rect.y - h.contentOffsetPx[1]], [layerX0, layerY0]);
  assert.deepEqual([h.contentOffsetPx[0] + h.rect.width, h.contentOffsetPx[1] + h.rect.height], [168, 168]);
  assert.deepEqual(h.quadSizePx, [h.layerRect.width, h.layerRect.height]);
  const params = comp.endGroup(h);
  assert.deepEqual(params.contentOffsetPx, [68, 68]);
  assert.deepEqual(params.quadSizePx, [236, 236]);
  approxArray(params.uvRect, [0, 0, 236 / 256, 236 / 256], 1e-12, 'content 236x236 in 256x256 bucket');
  approxEqual(params.uvRect[2], 236 / 256, 1e-12);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (4b): clipRect intersects desired halo before the limit check (clipped shadow stays within limit)', () => {
  const { env, pool, comp, acquires } = setup({
    poolMaxWidth: 1024, poolMaxHeight: 1024, viewportWidth: 800, viewportHeight: 600,
  });
  const bounds = [100, 50, 100, 100];
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds,
    children: [{ bounds, filter: 'drop-shadow(2000px 1500px 50px black)' }],
    clipRect: [100, 50, 100, 100],
  });
  assert.deepEqual(h.layerRect, { x: 100, y: 50, width: 100, height: 100 });
  assert.deepEqual(acquires, [{ width: 100, height: 100, contentW: 100, contentH: 100, needDepth: true }]);
  assert.ok(h.clipScissor, 'clip scissor still enforced at composite time');
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
