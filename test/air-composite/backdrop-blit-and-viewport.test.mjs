import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createElementFilterPass } from '../../src/air-composite/filter-exec.mjs';
import {
  createBackdropBlurPass,
  getSnapshotSourceMeta,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { backdropFilterPassPlan } from '../../src/air-composite/blur.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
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

// M1434: S3-identified fixes in the backdrop/filter snapshot + backdrop viewport
// pad workaround:
//  1. The blitFramebuffer fallback (gl without copyTexSubImage2D) previously
//     blitted the 1000x900 capture into destination rect (0, 0, handle.width,
//     handle.height) = (0, 0, 1024, 928) -> non-uniform NEAREST stretch, and
//     left contentCaptured=false so no snapshot source meta was registered and
//     downstream UV mapping (padded legacy) disagreed with the copy path.
//     Both blit fallbacks now copy 1:1 into the bottom-left content rect and
//     register the same SNAPSHOT_SOURCE_META as the copy path.
//  2. The backdrop-blur-pass default-framebuffer padY viewport extension is
//     restored to the exact saved [x, y, w, h] by a dedicated try/finally on
//     success, error-return and thrown-exception paths.

const VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
const CONTENT_W = 1000;
const CONTENT_H = 900;
const TEX_W = 1024;
const TEX_H = 928;
const PAD_TOP = TEX_H - CONTENT_H;
const PAD_Y = TEX_H - CONTENT_H;

function makeEnv(width = CONTENT_W, height = CONTENT_H) {
  const env = createMockGL({ defaultViewportWidth: width, defaultViewportHeight: height });
  env.gl.viewport(0, 0, width, height);
  return env;
}

function makeBucketPool(env) {
  return createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
}

function makeFilterItem(bounds, overrides = {}) {
  const state = overrides.state !== undefined ? overrides.state : buildFilterState('brightness(1.5) grayscale(1)');
  const { state: _state, ...rest } = overrides;
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: bounds.slice(),
    bounds: bounds.slice(),
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: 0,
      blurPx: 0,
      steps: state ? state.steps : [],
      alpha: state ? state.alpha : 1,
      filterAlpha: state ? state.filterAlpha : 1,
      needsOffscreenPass: state ? state.needsOffscreenPass : false,
      supported: state ? state.supported : true,
      unsupported: state ? state.unsupported : [],
      state,
    },
    ...rest,
  };
}

function makeBackdropItem(bounds, overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 21,
    bounds: bounds.slice(),
    rect: bounds.slice(),
    radius: [0, 0, 0, 0],
    blur: 4,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function contentUvRectFor(rect, { contentHeight, textureWidth, textureHeight }) {
  return [
    rect[0] / textureWidth,
    (contentHeight - (rect[1] + rect[3])) / textureHeight,
    (rect[0] + rect[2]) / textureWidth,
    (contentHeight - rect[1]) / textureHeight,
  ];
}

function mapWindowToContentUv(windowRect) {
  return contentUvRectFor(windowRect, {
    contentHeight: CONTENT_H,
    textureWidth: TEX_W,
    textureHeight: TEX_H,
  });
}

function texelFromUv(uv, texW, texH) {
  return {
    left: uv[0] * texW,
    right: uv[2] * texW,
    topRow: (1 - uv[3]) * texH,
    bottomRow: (1 - uv[1]) * texH,
  };
}

function metaFields(meta) {
  assert.ok(meta, 'snapshot source meta must be registered');
  return {
    contentWidth: meta.contentWidth,
    contentHeight: meta.contentHeight,
    textureWidth: meta.textureWidth,
    textureHeight: meta.textureHeight,
  };
}

function spyViewport(env) {
  const calls = [];
  const original = env.gl.viewport;
  env.gl.viewport = function trackedViewport(x, y, w, h) {
    calls.push([x, y, w, h]);
    return original.call(this, x, y, w, h);
  };
  return {
    calls,
    restore() {
      env.gl.viewport = original;
    },
  };
}

function findUniformDraw(draws, predicate) {
  return draws.find((draw) => draw && draw.uniforms && predicate(draw.uniforms));
}

test('M1434 backdrop-blur-pass: blitFramebuffer fallback copies content 1:1 into the content rect and matches copyTexSubImage2D meta/UVs', () => {
  const viewportCases = [
    { label: 'viewport origin 0,0', origin: null },
    { label: 'viewport origin 7,11', origin: [7, 11, CONTENT_W, CONTENT_H] },
  ];
  for (const { label, origin } of viewportCases) {
    const vx = origin ? origin[0] : 0;
    const vy = origin ? origin[1] : 0;
    const ctxViewport = origin || VIEWPORT;

    const run = (forceBlit) => {
      const env = makeEnv();
      env.gl.viewport(vx, vy, CONTENT_W, CONTENT_H);
      const pool = makeBucketPool(env);
      const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
      if (forceBlit) delete env.gl.copyTexSubImage2D;
      const item = makeBackdropItem([50, 20, 460, 112], { blur: 4 });
      const ctx = { viewport: ctxViewport, backdropItems: [{ item, itemIndex: 0 }] };
      const snap = pass.snapshot(ctx);
      return { env, pool, pass, ctx, snap };
    };

    const copyRun = run(false);
    const blitRun = run(true);

    for (const [kind, { env, snap }] of [['copy', copyRun], ['blit', blitRun]]) {
      assert.equal(snap.ok, true, `${label} ${kind}: snapshot ok`);
      assert.equal(snap.sourceWidth, TEX_W, `${label} ${kind}: pooled bucket width exposed`);
      assert.equal(snap.sourceHeight, TEX_H, `${label} ${kind}: pooled bucket height exposed`);
      assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H], `${label} ${kind}: content bounds exposed`);
      assert.equal(snap.contentWidth, CONTENT_W, `${label} ${kind}: contentWidth`);
      assert.equal(snap.contentHeight, CONTENT_H, `${label} ${kind}: contentHeight`);
      assert.deepEqual(metaFields(getSnapshotSourceMeta(snap.sourceTexture)), {
        contentWidth: CONTENT_W,
        contentHeight: CONTENT_H,
        textureWidth: TEX_W,
        textureHeight: TEX_H,
      }, `${label} ${kind}: snapshot source meta recorded`);
      assert.deepEqual(env.state.viewport, [vx, vy, CONTENT_W, CONTENT_H], `${label} ${kind}: caller viewport untouched by snapshot`);
      assert.deepEqual(env.errors, [], `${label} ${kind}: zero GL errors`);
    }

    // Copy path capture geometry: src viewport rect -> bottom-left (0,0).
    assert.equal(copyRun.env.state.copyHistory.length, 1, `${label}: copy path uses copyTexSubImage2D`);
    assert.equal(copyRun.env.state.blitHistory.length, 0, `${label}: copy path issues no blit`);
    const copyRec = copyRun.env.state.copyHistory[0];
    assert.deepEqual([copyRec.srcX, copyRec.srcY, copyRec.width, copyRec.height], [vx, vy, CONTENT_W, CONTENT_H],
      `${label}: copy reads the viewport capture rect`);
    assert.deepEqual([copyRec.dstX, copyRec.dstY], [0, 0], `${label}: copy writes bottom-left at (0,0)`);

    // Blit path: exact 1:1 content rect, never the bucket size.
    assert.equal(blitRun.env.state.copyHistory.length, 0, `${label}: blit fallback avoids copyTexSubImage2D`);
    assert.equal(blitRun.env.state.blitHistory.length, 1, `${label}: blit fallback issued one blitFramebuffer`);
    const blitRec = blitRun.env.state.blitHistory[0];
    assert.deepEqual(blitRec.src, [vx, vy, vx + CONTENT_W, vy + CONTENT_H],
      `${label}: blit source is the viewport capture rect`);
    assert.deepEqual(blitRec.dst, [0, 0, CONTENT_W, CONTENT_H],
      `${label}: blit destination is the content rect (1000x900), never the 1024x928 bucket`);
    assert.equal(blitRec.dst[2] - blitRec.dst[0], blitRec.src[2] - blitRec.src[0], `${label}: blit X scale is 1:1`);
    assert.equal(blitRec.dst[3] - blitRec.dst[1], blitRec.src[3] - blitRec.src[1], `${label}: blit Y scale is 1:1`);
    assert.equal(blitRec.writtenWidth, CONTENT_W, `${label}: blit writes content width`);
    assert.equal(blitRec.writtenHeight, CONTENT_H, `${label}: blit writes content height`);
    assert.equal(blitRec.writtenPixels, CONTENT_W * CONTENT_H, `${label}: blit writes exactly content texels`);
    assert.notEqual(blitRec.writtenPixels, TEX_W * TEX_H, `${label}: blit never stretches to bucket texel count`);
    assert.equal(blitRec.mask, GL.COLOR_BUFFER_BIT, `${label}: blit color mask`);
    assert.equal(blitRec.filter, GL.NEAREST, `${label}: blit NEAREST filter`);
    assert.equal(blitRec.scissorTest, false, `${label}: blit runs with scissor disabled`);
    const blitMeta = getSnapshotSourceMeta(blitRun.snap.sourceTexture);
    assert.equal(blitRec.drawFramebuffer, blitMeta.framebuffer, `${label}: blit draws into the pooled handle framebuffer`);
    assert.equal(blitRec.readFramebuffer, null, `${label}: blit reads the caller default framebuffer`);

    // Destination bucket is fully cleared transparent before the blit.
    const clearIdx = blitRun.env.calls.findIndex((c) => c.method === 'clear'
      && (c.args[0] & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
    const blitIdx = blitRun.env.calls.findIndex((c) => c.method === 'blitFramebuffer');
    assert.ok(clearIdx !== -1 && blitIdx !== -1 && clearIdx < blitIdx,
      `${label}: destination FBO clear precedes blitFramebuffer`);
    const clearRec = blitRun.env.state.clearHistory[blitRun.env.state.clearHistory.length - 1];
    assert.equal(clearRec.framebuffer, blitMeta.framebuffer, `${label}: clear targets the bucket framebuffer`);
    assert.deepEqual(clearRec.clearColor, [0, 0, 0, 0], `${label}: bucket padding cleared transparent`);
    assert.equal(clearRec.scissorTest, false, `${label}: clear covers the whole bucket (scissor disabled)`);
    assert.equal(clearRec.mask, GL.COLOR_BUFFER_BIT, `${label}: clear mask`);

    // Blit and copy expose identical snapshot source meta.
    assert.deepEqual(
      metaFields(blitMeta),
      metaFields(getSnapshotSourceMeta(copyRun.snap.sourceTexture)),
      `${label}: blit and copy register identical snapshot source meta`,
    );

    // Present both snapshots and compare the resulting draw stream.
    const copyDrawsBefore = copyRun.env.state.drawHistory.length;
    const copyRes = copyRun.snap.present(copyRun.ctx);
    assert.equal(copyRes.ok, true, `${label}: copy present ok`);
    assert.deepEqual(copyRun.env.errors, [], `${label}: copy present zero GL errors`);
    const copyDraws = copyRun.env.state.drawHistory.slice(copyDrawsBefore);

    const blitDrawsBefore = blitRun.env.state.drawHistory.length;
    const blitRes = blitRun.snap.present(blitRun.ctx);
    assert.equal(blitRes.ok, true, `${label}: blit present ok`);
    assert.deepEqual(blitRun.env.errors, [], `${label}: blit present zero GL errors`);
    const blitDraws = blitRun.env.state.drawHistory.slice(blitDrawsBefore);

    assert.equal(blitDraws.length, copyDraws.length, `${label}: blit and copy run the same blur chain`);
    assert.ok(blitDraws.length >= 2, `${label}: copy/blur chain + composite recorded`);
    assert.deepEqual(copyRun.env.state.viewport, [vx, vy, CONTENT_W, CONTENT_H], `${label}: copy present restores caller viewport`);
    assert.deepEqual(blitRun.env.state.viewport, [vx, vy, CONTENT_W, CONTENT_H], `${label}: blit present restores caller viewport`);

    const plan = backdropFilterPassPlan({
      rect: [50, 20, 460, 112],
      radius: 0,
      blurPx: 4,
      viewportWidth: CONTENT_W,
      viewportHeight: CONTENT_H,
    });
    const [wx, wy, ww, wh] = plan.windowRect;
    const expectedUv = mapWindowToContentUv(plan.windowRect);
    approxArray(copyDraws[0].uniforms.u_uvRect, expectedUv, 1e-9, `${label}: copy window UV samples content rows`);
    approxArray(blitDraws[0].uniforms.u_uvRect, expectedUv, 1e-9, `${label}: blit window UV samples the same content rows`);
    const blitTexel = texelFromUv(blitDraws[0].uniforms.u_uvRect, TEX_W, TEX_H);
    approxEqual(blitTexel.left, wx, 1e-9, `${label}: blit UV left maps to CSS x`);
    approxEqual(blitTexel.right, wx + ww, 1e-9, `${label}: blit UV right maps to CSS x + w`);
    approxEqual(blitTexel.topRow - PAD_TOP, wy, 1e-9, `${label}: blit UV top maps to CSS y (no 28px shift)`);
    approxEqual(blitTexel.bottomRow - PAD_TOP, wy + wh, 1e-9, `${label}: blit UV bottom maps to CSS y + h`);

    const copyComposite = copyDraws[copyDraws.length - 1];
    const blitComposite = blitDraws[blitDraws.length - 1];
    assert.deepEqual(blitComposite.uniforms.u_rect, copyComposite.uniforms.u_rect, `${label}: composite u_rect parity`);
    assert.deepEqual(blitComposite.uniforms.u_rect, [50, 20 + PAD_TOP, 460, 112], `${label}: composite region uses virtual padded frame`);
    assert.deepEqual(blitComposite.uniforms.u_window, copyComposite.uniforms.u_window, `${label}: composite u_window parity`);
    assert.deepEqual(blitComposite.uniforms.u_window, [wx, wy + PAD_TOP, ww, wh], `${label}: composite window uses virtual padded frame`);
    assert.deepEqual(blitComposite.uniforms.u_quadRect, copyComposite.uniforms.u_quadRect, `${label}: composite u_quadRect parity`);
    approxArray(blitComposite.uniforms.u_uvRect, copyComposite.uniforms.u_uvRect, 1e-9, `${label}: composite u_uvRect parity`);
    assert.deepEqual(blitComposite.viewport, copyComposite.viewport, `${label}: composite viewport parity`);
    assert.deepEqual(blitComposite.viewport, [vx, vy, CONTENT_W, TEX_H], `${label}: composite covers the virtual frame height`);

    for (const { env, pool, pass, snap } of [copyRun, blitRun]) {
      assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, `${label}: snapshot meta released with the lease`);
      assert.equal(pool.getStats().inUse, 0, `${label}: zero leaked pool FBOs`);
      pass.dispose();
    }
  }
});

test('M1434 filter-exec: blitFramebuffer fallback copies content 1:1 into the content rect and matches copyTexSubImage2D meta/UVs', () => {
  const region = [63, 698, 50, 59];
  const viewportCases = [
    { label: 'viewport origin 0,0', origin: null },
    { label: 'viewport origin 5,9', origin: [5, 9, CONTENT_W, CONTENT_H] },
  ];
  for (const { label, origin } of viewportCases) {
    const vx = origin ? origin[0] : 0;
    const vy = origin ? origin[1] : 0;
    const ctxViewport = origin || VIEWPORT;

    const run = (forceBlit) => {
      const env = makeEnv();
      env.gl.viewport(vx, vy, CONTENT_W, CONTENT_H);
      const pool = makeBucketPool(env);
      const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
      if (forceBlit) delete env.gl.copyTexSubImage2D;
      const item = makeFilterItem(region);
      const ctx = { viewport: ctxViewport, filterItems: [item] };
      const snap = pass.snapshot(ctx);
      return { env, pool, pass, ctx, snap };
    };

    const copyRun = run(false);
    const blitRun = run(true);

    for (const [kind, { env, snap }] of [['copy', copyRun], ['blit', blitRun]]) {
      assert.equal(snap.ok, true, `${label} ${kind}: snapshot ok`);
      assert.equal(snap.sourceWidth, TEX_W, `${label} ${kind}: pooled bucket width exposed`);
      assert.equal(snap.sourceHeight, TEX_H, `${label} ${kind}: pooled bucket height exposed`);
      assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H], `${label} ${kind}: content bounds exposed`);
      assert.equal(snap.contentWidth, CONTENT_W, `${label} ${kind}: contentWidth`);
      assert.equal(snap.contentHeight, CONTENT_H, `${label} ${kind}: contentHeight`);
      assert.deepEqual(metaFields(getSnapshotSourceMeta(snap.sourceTexture)), {
        contentWidth: CONTENT_W,
        contentHeight: CONTENT_H,
        textureWidth: TEX_W,
        textureHeight: TEX_H,
      }, `${label} ${kind}: snapshot source meta recorded`);
      assert.deepEqual(env.state.viewport, [vx, vy, CONTENT_W, CONTENT_H], `${label} ${kind}: caller viewport untouched by snapshot`);
      assert.deepEqual(env.errors, [], `${label} ${kind}: zero GL errors`);
    }

    assert.equal(copyRun.env.state.copyHistory.length, 1, `${label}: copy path uses copyTexSubImage2D`);
    assert.equal(copyRun.env.state.blitHistory.length, 0, `${label}: copy path issues no blit`);
    const copyRec = copyRun.env.state.copyHistory[0];
    assert.deepEqual([copyRec.srcX, copyRec.srcY, copyRec.width, copyRec.height], [vx, vy, CONTENT_W, CONTENT_H],
      `${label}: copy reads the viewport capture rect`);
    assert.deepEqual([copyRec.dstX, copyRec.dstY], [0, 0], `${label}: copy writes bottom-left at (0,0)`);

    assert.equal(blitRun.env.state.copyHistory.length, 0, `${label}: blit fallback avoids copyTexSubImage2D`);
    assert.equal(blitRun.env.state.blitHistory.length, 1, `${label}: blit fallback issued one blitFramebuffer`);
    const blitRec = blitRun.env.state.blitHistory[0];
    assert.deepEqual(blitRec.src, [vx, vy, vx + CONTENT_W, vy + CONTENT_H],
      `${label}: blit source is the viewport capture rect`);
    assert.deepEqual(blitRec.dst, [0, 0, CONTENT_W, CONTENT_H],
      `${label}: blit destination is the content rect (1000x900), never the 1024x928 bucket`);
    assert.equal(blitRec.dst[2] - blitRec.dst[0], blitRec.src[2] - blitRec.src[0], `${label}: blit X scale is 1:1`);
    assert.equal(blitRec.dst[3] - blitRec.dst[1], blitRec.src[3] - blitRec.src[1], `${label}: blit Y scale is 1:1`);
    assert.equal(blitRec.writtenWidth, CONTENT_W, `${label}: blit writes content width`);
    assert.equal(blitRec.writtenHeight, CONTENT_H, `${label}: blit writes content height`);
    assert.equal(blitRec.writtenPixels, CONTENT_W * CONTENT_H, `${label}: blit writes exactly content texels`);
    assert.notEqual(blitRec.writtenPixels, TEX_W * TEX_H, `${label}: blit never stretches to bucket texel count`);
    assert.equal(blitRec.mask, GL.COLOR_BUFFER_BIT, `${label}: blit color mask`);
    assert.equal(blitRec.filter, GL.NEAREST, `${label}: blit NEAREST filter`);
    assert.equal(blitRec.scissorTest, false, `${label}: blit runs with scissor disabled`);
    const blitMeta = getSnapshotSourceMeta(blitRun.snap.sourceTexture);
    assert.equal(blitRec.drawFramebuffer, blitMeta.framebuffer, `${label}: blit draws into the pooled handle framebuffer`);
    assert.equal(blitRec.readFramebuffer, null, `${label}: blit reads the caller default framebuffer`);

    const clearIdx = blitRun.env.calls.findIndex((c) => c.method === 'clear'
      && (c.args[0] & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
    const blitIdx = blitRun.env.calls.findIndex((c) => c.method === 'blitFramebuffer');
    assert.ok(clearIdx !== -1 && blitIdx !== -1 && clearIdx < blitIdx,
      `${label}: destination FBO clear precedes blitFramebuffer`);
    const clearRec = blitRun.env.state.clearHistory[blitRun.env.state.clearHistory.length - 1];
    assert.equal(clearRec.framebuffer, blitMeta.framebuffer, `${label}: clear targets the bucket framebuffer`);
    assert.deepEqual(clearRec.clearColor, [0, 0, 0, 0], `${label}: bucket padding cleared transparent`);
    assert.equal(clearRec.scissorTest, false, `${label}: clear covers the whole bucket (scissor disabled)`);
    assert.equal(clearRec.mask, GL.COLOR_BUFFER_BIT, `${label}: clear mask`);

    assert.deepEqual(
      metaFields(blitMeta),
      metaFields(getSnapshotSourceMeta(copyRun.snap.sourceTexture)),
      `${label}: blit and copy register identical snapshot source meta`,
    );

    const copyDrawsBefore = copyRun.env.state.drawHistory.length;
    const copyRes = copyRun.snap.present(copyRun.ctx);
    assert.equal(copyRes.ok, true, `${label}: copy present ok`);
    assert.deepEqual(copyRun.env.errors, [], `${label}: copy present zero GL errors`);
    const copyDraws = copyRun.env.state.drawHistory.slice(copyDrawsBefore);

    const blitDrawsBefore = blitRun.env.state.drawHistory.length;
    const blitRes = blitRun.snap.present(blitRun.ctx);
    assert.equal(blitRes.ok, true, `${label}: blit present ok`);
    assert.deepEqual(blitRun.env.errors, [], `${label}: blit present zero GL errors`);
    const blitDraws = blitRun.env.state.drawHistory.slice(blitDrawsBefore);

    const copyFilterDraw = findUniformDraw(copyDraws, (u) => u.u_filterStepCount !== undefined);
    const blitFilterDraw = findUniformDraw(blitDraws, (u) => u.u_filterStepCount !== undefined);
    assert.ok(copyFilterDraw, `${label}: copy path filter composite draw recorded`);
    assert.ok(blitFilterDraw, `${label}: blit path filter composite draw recorded`);

    const expectedUv = contentUvRectFor(region, {
      contentHeight: CONTENT_H,
      textureWidth: TEX_W,
      textureHeight: TEX_H,
    });
    approxArray(copyFilterDraw.uniforms.u_uvRect, expectedUv, 1e-9, `${label}: copy filter UV samples content rows`);
    approxArray(blitFilterDraw.uniforms.u_uvRect, expectedUv, 1e-9, `${label}: blit filter UV samples the same content rows`);
    approxArray(blitFilterDraw.uniforms.u_uvRect, copyFilterDraw.uniforms.u_uvRect, 1e-9, `${label}: filter u_uvRect parity between copy and blit`);
    const texel = texelFromUv(blitFilterDraw.uniforms.u_uvRect, TEX_W, TEX_H);
    approxEqual(texel.left, region[0], 1e-9, `${label}: blit filter UV left maps to CSS x`);
    approxEqual(texel.right, region[0] + region[2], 1e-9, `${label}: blit filter UV right maps to CSS x + w`);
    approxEqual(texel.topRow - PAD_TOP, region[1], 1e-9, `${label}: blit filter UV top maps to CSS y (no 28px shift)`);
    approxEqual(texel.bottomRow - PAD_TOP, region[1] + region[3], 1e-9, `${label}: blit filter UV bottom maps to CSS y + h`);
    assert.deepEqual(blitFilterDraw.uniforms.u_layerSizePx, copyFilterDraw.uniforms.u_layerSizePx, `${label}: filter layer size parity`);
    assert.deepEqual(blitFilterDraw.uniforms.u_viewport, copyFilterDraw.uniforms.u_viewport, `${label}: filter u_viewport parity`);
    assert.deepEqual(blitFilterDraw.viewport, copyFilterDraw.viewport, `${label}: filter draw viewport parity`);
    assert.deepEqual(blitRun.env.state.viewport, [vx, vy, CONTENT_W, CONTENT_H], `${label}: filter present restores caller viewport`);

    for (const { env, pool, pass, snap } of [copyRun, blitRun]) {
      assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, `${label}: snapshot meta released with the lease`);
      assert.equal(pool.getStats().inUse, 0, `${label}: zero leaked pool FBOs`);
      pass.dispose();
    }
  }
});

function setupPaddedBackdropPresent() {
  const env = makeEnv();
  env.gl.viewport(13, 7, CONTENT_W, CONTENT_H);
  const pool = makeBucketPool(env);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeBackdropItem([50, 20, 460, 112], { blur: 4 });
  const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(getSnapshotSourceMeta(snap.sourceTexture).contentHeight, CONTENT_H);
  assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H], 'snapshot restored the caller viewport');
  return { env, pool, pass, snap, ctx };
}

test('M1434 backdrop-blur-pass: padY viewport extension is restored to the exact saved viewport on return with mid-pass host observation', () => {
  const { env, pool, pass, snap, ctx } = setupPaddedBackdropPresent();
  const vpSpy = spyViewport(env);
  const originalDrawArrays = env.gl.drawArrays;
  const drawObservations = [];
  // Host callback / GL interceptor invoked mid-pass: records the active
  // viewport of every draw (including the default-framebuffer composite back).
  env.gl.drawArrays = function hostObservedDraw(mode, first, count) {
    drawObservations.push({
      viewport: Array.from(env.gl.getParameter(env.gl.VIEWPORT)),
      framebuffer: env.state.framebuffers.draw,
    });
    return originalDrawArrays.call(this, mode, first, count);
  };

  const res = snap.present(ctx);
  assert.equal(res.ok, true, 'padded backdrop present ok');
  assert.deepEqual(env.errors, [], 'no GL errors');

  // The padY extension is still required for the default-framebuffer
  // composite-back pass of the virtual padded frame (blur.mjs reads the
  // caller's current viewport): the host observing mid-pass sees the
  // extended viewport on the composite-back draw.
  const compositeBackDraw = drawObservations.find((d) => d.framebuffer === null);
  assert.ok(compositeBackDraw, 'default-framebuffer composite-back draw recorded');
  assert.deepEqual(compositeBackDraw.viewport, [13, 7, CONTENT_W, TEX_H],
    'mid-pass host observation sees the virtual-frame extended viewport on the composite-back draw');
  assert.ok(vpSpy.calls.some((call) => call[0] === 13 && call[1] === 7 && call[2] === CONTENT_W && call[3] === TEX_H),
    'gl.viewport received the padY-extended height during the pass');

  // On return the host-visible viewport is restored to the exact saved array.
  assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H], 'caller viewport restored exactly after present');
  assert.deepEqual(vpSpy.calls[vpSpy.calls.length - 1], [13, 7, CONTENT_W, CONTENT_H],
    'last gl.viewport call restores the exact saved [x, y, w, h]');

  assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, 'snapshot meta released');
  assert.equal(pool.getStats().inUse, 0, 'zero leaked pool FBOs');
  vpSpy.restore();
  pass.dispose();
});

test('M1434 backdrop-blur-pass: padY viewport is restored exactly when a host callback mutates gl.viewport mid-pass', () => {
  const { env, pool, pass, snap, ctx } = setupPaddedBackdropPresent();
  const vpSpy = spyViewport(env);
  const originalDrawArrays = env.gl.drawArrays;
  let mutated = false;
  env.gl.drawArrays = function hostMutatingDraw(mode, first, count) {
    if (!mutated) {
      mutated = true;
      // Host callback re-enters GL mid-pass and leaves a foreign viewport.
      env.gl.viewport(1, 2, 3, 4);
    }
    return originalDrawArrays.call(this, mode, first, count);
  };

  const res = snap.present(ctx);
  assert.equal(res.ok, true, 'present still succeeds');
  assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H],
    'host viewport mutation mid-pass never leaks out of the padded pass');
  assert.deepEqual(vpSpy.calls[vpSpy.calls.length - 1], [13, 7, CONTENT_W, CONTENT_H],
    'final gl.viewport call restores the exact saved viewport');
  assert.equal(pool.getStats().inUse, 0, 'zero leaked pool FBOs');
  vpSpy.restore();
  pass.dispose();
});

test('M1434 backdrop-blur-pass: padY viewport is restored exactly when the blur executor throws mid-pass', () => {
  // Throw path (default throwOnError): exception mid-blur, host catches the throw.
  {
    const { env, pool, pass, snap, ctx } = setupPaddedBackdropPresent();
    const vpSpy = spyViewport(env);
    const originalDrawArrays = env.gl.drawArrays;
    env.gl.drawArrays = function throwingDraw() {
      throw new Error('synthetic mid-blur host failure');
    };
    assert.throws(
      () => snap.present(ctx),
      /synthetic mid-blur host failure/,
      'mid-blur exception propagates (wrapped) to the caller',
    );
    env.errors.length = 0;
    assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H],
      'caller viewport restored exactly on thrown mid-blur exception');
    assert.deepEqual(vpSpy.calls[vpSpy.calls.length - 1], [13, 7, CONTENT_W, CONTENT_H],
      'last gl.viewport call restores the exact saved viewport on exception');
    assert.ok(vpSpy.calls.some((call) => call[3] === TEX_H), 'padY extension was exercised before the throw');
    assert.equal(env.state.framebuffers.draw, null, 'caller draw framebuffer restored on exception');
    assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, 'snapshot meta released after failed present');
    assert.equal(pool.getStats().inUse, 0, 'snapshot lease released on failed present');
    env.gl.drawArrays = originalDrawArrays;
    vpSpy.restore();
    pass.dispose();
  }

  // ADR-037 fail-closed: throwOnError:false is no longer swallowed; mid-pass
  // composite failures throw a typed BackdropBlurPassError after restoring state.
  {
    const { env, pool, pass, snap, ctx } = setupPaddedBackdropPresent();
    const vpSpy = spyViewport(env);
    const originalDrawArrays = env.gl.drawArrays;
    env.gl.drawArrays = function throwingCompositeDraw(mode, first, count) {
      if (env.state.framebuffers.draw === null) {
        throw new Error('synthetic mid-blur composite failure');
      }
      return originalDrawArrays.call(this, mode, first, count);
    };
    assert.throws(
      () => snap.present(ctx, { throwOnError: false }),
      (err) => err
        && err.name === 'BackdropBlurPassError'
        && err.code === 'ERR_AIR_BACKDROP_BLUR_PASS_FAILED'
        && err.cause
        && /synthetic mid-blur composite failure/.test(String(err.cause.message)),
      'error-return option still throws typed BackdropBlurPassError with cause chain',
    );
    assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H],
      'caller viewport restored exactly on thrown composite failure');
    assert.deepEqual(vpSpy.calls[vpSpy.calls.length - 1], [13, 7, CONTENT_W, CONTENT_H],
      'last gl.viewport call restores the exact saved viewport on composite failure');
    assert.ok(vpSpy.calls.some((call) => call[3] === TEX_H), 'padY extension was exercised before the composite failure');
    assert.equal(env.state.framebuffers.draw, null, 'caller draw framebuffer restored on composite failure');
    assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, 'snapshot meta released on composite failure');
    assert.equal(pool.getStats().inUse, 0, 'snapshot lease released on composite failure');
    env.gl.drawArrays = originalDrawArrays;
    vpSpy.restore();
    pass.dispose();
  }
});

test('M1434 backdrop-blur-pass: padY viewport is restored even when the remaining GL state restore throws', () => {
  const { env, pool, pass, snap, ctx } = setupPaddedBackdropPresent();
  const vpSpy = spyViewport(env);
  const originalDrawArrays = env.gl.drawArrays;
  const originalBindFramebuffer = env.gl.bindFramebuffer;
  let compositeBackDrawn = false;
  let restoreBindsToFail = 3;
  env.gl.drawArrays = function trackedCompositeDraw(mode, first, count) {
    const result = originalDrawArrays.call(this, mode, first, count);
    if (env.state.framebuffers.draw === null) compositeBackDrawn = true;
    return result;
  };
  env.gl.bindFramebuffer = function failingRestoreBind(target, framebuffer) {
    if (compositeBackDrawn && restoreBindsToFail > 0
      && target === GL.DRAW_FRAMEBUFFER && (framebuffer === null || framebuffer === undefined)) {
      restoreBindsToFail -= 1;
      throw new Error('synthetic restore bindFramebuffer failure');
    }
    return originalBindFramebuffer.call(this, target, framebuffer);
  };

  assert.throws(
    () => snap.present(ctx),
    /synthetic restore bindFramebuffer failure/,
    'a failing state-restore step still surfaces the failure',
  );
  assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H],
    'exact saved viewport is restored before any other state restore runs');
  assert.deepEqual(vpSpy.calls[vpSpy.calls.length - 1], [13, 7, CONTENT_W, CONTENT_H],
    'dedicated viewport finally restores the exact saved array even when restoreGLState throws');
  assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, 'snapshot meta released');
  assert.equal(pool.getStats().inUse, 0, 'snapshot lease released');
  env.gl.drawArrays = originalDrawArrays;
  env.gl.bindFramebuffer = originalBindFramebuffer;
  vpSpy.restore();
  pass.dispose();
});

test('M1434 backdrop-blur-pass: consecutive padded items each restore the exact saved viewport', () => {
  const env = makeEnv();
  env.gl.viewport(13, 7, CONTENT_W, CONTENT_H);
  const pool = makeBucketPool(env);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const itemA = makeBackdropItem([50, 20, 460, 112], { blur: 4, nodeId: 21 });
  const itemB = makeBackdropItem([120, 300, 200, 80], { blur: 2, nodeId: 22 });
  const ctx = {
    viewport: VIEWPORT,
    backdropItems: [{ item: itemA, itemIndex: 0 }, { item: itemB, itemIndex: 1 }],
  };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  const vpSpy = spyViewport(env);
  const res = snap.present(ctx);
  assert.equal(res.ok, true, 'two padded backdrop items applied');
  assert.equal(res.appliedCount, 2);
  assert.deepEqual(env.errors, [], 'no GL errors');
  const extendedCalls = vpSpy.calls.filter((call) => call[3] === TEX_H);
  assert.ok(extendedCalls.length >= 2, 'both items exercised the padY viewport extension');
  assert.equal(extendedCalls[0][2], CONTENT_W, 'extended viewport keeps the saved width');
  assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H],
    'caller viewport restored exactly after the multi-item pass');
  assert.deepEqual(vpSpy.calls[vpSpy.calls.length - 1], [13, 7, CONTENT_W, CONTENT_H],
    'final gl.viewport call restores the exact saved viewport');
  assert.equal(pool.getStats().inUse, 0, 'zero leaked pool FBOs');
  vpSpy.restore();
  pass.dispose();
});

test('M1434 backdrop-blur-pass + filter-exec: exact-size (unpadded) snapshot path does not rewrite the caller viewport', () => {
  const env = makeEnv();
  env.gl.viewport(13, 7, CONTENT_W, CONTENT_H);
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: 1 });
  const backdropPass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeBackdropItem([50, 20, 460, 112], { blur: 0 });
  const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
  const snap = backdropPass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(snap.sourceWidth, CONTENT_W);
  assert.equal(snap.sourceHeight, CONTENT_H);
  const vpSpy = spyViewport(env);
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  assert.ok(!vpSpy.calls.some((call) => call[3] !== CONTENT_H || call[2] !== CONTENT_W),
    'exact-size snapshot never extends the default viewport');
  assert.deepEqual(env.state.viewport, [13, 7, CONTENT_W, CONTENT_H], 'caller viewport unchanged');
  assert.equal(pool.getStats().inUse, 0);
  vpSpy.restore();
  backdropPass.dispose();

  const filterEnv = makeEnv();
  filterEnv.gl.viewport(13, 7, CONTENT_W, CONTENT_H);
  const filterPool = createFboPool({ gl: filterEnv.gl, maxWidth: 4096, maxHeight: 4096 });
  const filterPass = createElementFilterPass({ gl: filterEnv.gl, fboPool: filterPool });
  const filterItem = makeFilterItem([63, 698, 50, 59]);
  const filterCtx = { viewport: VIEWPORT, filterItems: [filterItem] };
  const filterSnap = filterPass.snapshot(filterCtx);
  assert.equal(filterSnap.ok, true);
  const filterVpSpy = spyViewport(filterEnv);
  const filterRes = filterSnap.present(filterCtx);
  assert.equal(filterRes.ok, true);
  assert.deepEqual(filterEnv.errors, []);
  assert.deepEqual(filterEnv.state.viewport, [13, 7, CONTENT_W, CONTENT_H],
    'filter pass present leaves the caller viewport exact (padded snapshot path)');
  assert.equal(filterPool.getStats().inUse, 0);
  filterVpSpy.restore();
  filterPass.dispose();
});
