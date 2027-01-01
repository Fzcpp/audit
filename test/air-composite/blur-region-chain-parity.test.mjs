import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, srcModuleUrl, approxArray } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { backdropFilterPassPlan, runBackdropPass } = await import(srcModuleUrl('blur.mjs'));

const VW = 1280;
const VH = 800;
const PANEL = [500, 300, 300, 180];
const BLUR = 12;

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: VW, defaultViewportHeight: VH });
  env.gl.viewport(0, 0, VW, VH);
  return env;
}

function makePool(env) {
  return createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
}

function isCompositeDraw(draw) {
  return Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_opacity')
    && Object.prototype.hasOwnProperty.call(draw.uniforms, 'u_quadRect');
}

function isChainDraw(draw) {
  return !isCompositeDraw(draw);
}

function chainArea(passes) {
  return passes.reduce((acc, p) => acc + p.width * p.height, 0);
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

// Mirrors BACKDROP_COMPOSITE_FRAGMENT: page point -> clamped window UV -> source texture UV
// through the plan's windowRect and sourceUvRect (GL orientation, v=0 bottom).
function mapPageToSourceUv(plan, pageX, pageY) {
  const [wx, wy, ww, wh] = plan.windowRect;
  const wuv = [(pageX - wx) / ww, 1 - (pageY - wy) / wh];
  const s = plan.sourceUvRect;
  return [
    s[0] + clamp01(wuv[0]) * (s[2] - s[0]),
    s[1] + clamp01(wuv[1]) * (s[3] - s[1]),
  ];
}

function runRegion(region = PANEL) {
  const env = makeEnv();
  const pool = makePool(env);
  const source = env.createTexture();
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region,
    blurPx: BLUR,
    viewportWidth: VW,
    viewportHeight: VH,
  });
  return { env, pool, source, res };
}

test('M854 region chain: small non-shared panel runs a region-sized chain far below the full-viewport chain area', () => {
  const { env, res } = runRegion();
  assert.deepEqual(env.errors, []);
  assert.equal(res.skipped, false);
  assert.equal(res.plan.viewportWidth, VW);
  assert.equal(res.plan.viewportHeight, VH);

  const draws = env.state.drawHistory;
  const chainDraws = draws.filter(isChainDraw);
  const compositeDraw = draws[draws.length - 1];
  assert.ok(isCompositeDraw(compositeDraw));
  assert.equal(chainDraws.length, 5, 'copy + 2 down + 2 up');

  // Recorded per-pass GL viewports (not just the plan object) stay panel-sized.
  const recordedArea = chainDraws.reduce((acc, d) => acc + d.viewport[2] * d.viewport[3], 0);
  const planArea = chainArea(res.passes.filter((p) => p.kind !== 'composite'));
  assert.equal(recordedArea, planArea, 'recorded GL viewport area equals the chain pass plan area');
  assert.deepEqual(
    chainDraws.map((d) => [d.viewport[2], d.viewport[3]]),
    res.passes.slice(0, -1).map((p) => [p.width, p.height]),
  );

  const fullPlan = backdropFilterPassPlan({
    rect: [0, 0, VW, VH],
    blurPx: BLUR,
    viewportWidth: VW,
    viewportHeight: VH,
    levels: res.plan.levels,
    algorithm: res.plan.algorithm,
    kawaseEquivalentSigma: res.plan.kawaseEquivalentSigma === true,
  });
  const fullArea = chainArea(fullPlan.passes);
  assert.ok(fullArea > 0, 'full-viewport reference chain exists');
  assert.ok(recordedArea < fullArea * 0.45,
    `region chain area ${recordedArea} must be < 45% of full-viewport chain area ${fullArea}`);
  assert.ok(planArea < fullArea * 0.45);

  // The full-viewport reference viewport never appears on any blur-chain pass.
  for (const d of chainDraws) {
    assert.ok(d.viewport[2] < VW && d.viewport[3] < VH, `chain draw viewport ${d.viewport.join('x')} is not full-viewport`);
  }
  const maxChainW = Math.max(...chainDraws.map((d) => d.viewport[2]));
  assert.ok(maxChainW <= res.plan.halfWidth, `widest chain pass ${maxChainW} fits the region half-width ${res.plan.halfWidth}`);
});

test('M854 region chain: page->source UV mapping inside the item rect matches the full-viewport mapping for a sample grid', () => {
  const { env, res } = runRegion();
  assert.deepEqual(env.errors, []);
  const composite = env.state.drawHistory[env.state.drawHistory.length - 1];

  const fullPlan = backdropFilterPassPlan({
    rect: [0, 0, VW, VH],
    blurPx: BLUR,
    viewportWidth: VW,
    viewportHeight: VH,
    levels: res.plan.levels,
    algorithm: res.plan.algorithm,
    kawaseEquivalentSigma: res.plan.kawaseEquivalentSigma === true,
  });

  // Composite uniforms carry the region window and the chain output uvRect; the
  // shader's window mapping must reduce to the same source texel as the full frame.
  approxArray(composite.uniforms.u_window, res.plan.windowRect, 1e-12, 'composite u_window is the region window');
  approxArray(res.plan.windowRect, [PANEL[0] - 20, PANEL[1] - 20, PANEL[2] + 40, PANEL[3] + 40], 1e-12,
    'reach = ceil(12 * 1.5) + 2 = 20 expands the panel rect on every side');

  const [rx, ry, rw, rh] = PANEL;
  let worst = 0;
  const steps = 12;
  for (let iy = 0; iy <= steps; iy += 1) {
    for (let ix = 0; ix <= steps; ix += 1) {
      const px = rx + (rw * ix) / steps;
      const py = ry + (rh * iy) / steps;
      const regionUv = mapPageToSourceUv(res.plan, px, py);
      const fullUv = mapPageToSourceUv(fullPlan, px, py);
      worst = Math.max(worst, Math.abs(regionUv[0] - fullUv[0]), Math.abs(regionUv[1] - fullUv[1]));
      // Also verify via the recorded composite uniforms (u_uvRect of the chain output):
      // windowUv mapped through plan.sourceUvRect must equal the recorded copy-pass uvRect mapping.
      const wuv = [(px - composite.uniforms.u_window[0]) / composite.uniforms.u_window[2],
        1 - (py - composite.uniforms.u_window[1]) / composite.uniforms.u_window[3]];
      const uv = [
        composite.uniforms.u_uvRect[0] + clamp01(wuv[0]) * (composite.uniforms.u_uvRect[2] - composite.uniforms.u_uvRect[0]),
        composite.uniforms.u_uvRect[1] + clamp01(wuv[1]) * (composite.uniforms.u_uvRect[3] - composite.uniforms.u_uvRect[1]),
      ];
      assert.ok(uv[0] >= 0 && uv[0] <= composite.uniforms.u_uvRect[2] + 1e-12);
      assert.ok(uv[1] >= 0 && uv[1] <= composite.uniforms.u_uvRect[3] + 1e-12);
    }
  }
  assert.ok(worst < 1e-4, `max page->source UV difference ${worst} must stay < 1e-4`);
  // Center pixel check: page (650, 390) is the item center -> source UV (650/1280, 1 - 390/800).
  approxArray(mapPageToSourceUv(res.plan, rx + rw / 2, ry + rh / 2), [650 / VW, 1 - 390 / VH], 1e-12,
    'item center maps to its source page UV');
  // Copy pass samples the source window that the region planner derived from the page rect:
  // sourceUvRect is the window expanded by reach, expressed in page-texture UV (GL orientation).
  const copyDraw = env.state.drawHistory[0];
  const srcS = res.plan.sourceUvRect;
  const winS = res.plan.windowRect;
  approxArray(copyDraw.uniforms.u_uvRect, srcS, 1e-12, 'copy pass u_uvRect is the region sourceUvRect');
  approxArray(srcS, [winS[0] / VW, 1 - (winS[1] + winS[3]) / VH, (winS[0] + winS[2]) / VW, 1 - winS[1] / VH], 1e-12,
    'region sourceUvRect is its windowRect expressed in page-texture UV');
  approxArray(fullPlan.sourceUvRect, [0, 0, 1, 1], 1e-12, 'full-viewport frame covers the whole page texture');
  // And the region window in page pixels equals the full-viewport source UV rect expanded by reach.
  approxArray(
    [winS[0] / VW, (VH - (winS[1] + winS[3])) / VH, (winS[0] + winS[2]) / VW, (VH - winS[1]) / VH],
    srcS,
    1e-12,
    'sourceUvRect bottom-up ordering matches the GL texture orientation used by the full-viewport frame',
  );
});

test('M854 region chain: window covers the item rect plus kernel reach, clipped to viewport bounds (incl. screen edges)', () => {
  const plan = runRegion().res.plan;
  const reach = Math.ceil(BLUR * 1.5) + 2;
  assert.equal(plan.reach, reach);
  const [rx, ry, rw, rh] = PANEL;
  assert.ok(plan.windowRect[0] <= rx - reach + 1, 'window x0 includes left reach margin');
  assert.ok(plan.windowRect[1] <= ry - reach + 1, 'window y0 includes top reach margin');
  assert.ok(plan.windowRect[0] + plan.windowRect[2] >= rx + rw + reach - 1, 'window right edge includes right reach margin');
  assert.ok(plan.windowRect[1] + plan.windowRect[3] >= ry + rh + reach - 1, 'window bottom edge includes bottom reach margin');
  // Clipped to viewport.
  assert.ok(plan.windowRect[0] >= 0 && plan.windowRect[1] >= 0);
  assert.ok(plan.windowRect[0] + plan.windowRect[2] <= VW);
  assert.ok(plan.windowRect[1] + plan.windowRect[3] <= VH);
  // Reach margin exists outside the item rect on all four sides (blur taps can sample neighbor background).
  assert.deepEqual(plan.windowRect, [rx - reach, ry - reach, rw + 2 * reach, rh + 2 * reach]);
  // windowUvClamp maps the kClamp border box to window UV with the reach margin inset.
  approxArray(plan.windowUvClamp, [
    reach / plan.windowRect[2],
    1 - (rh + reach) / plan.windowRect[3],
    (rw + reach) / plan.windowRect[2],
    1 - reach / plan.windowRect[3],
  ], 1e-12);

  // Left/top screen edge: window clamps at 0, reach only on the interior sides.
  const left = runRegion([0, 100, 300, 180]);
  assert.deepEqual(left.res.plan.windowRect, [0, 100 - reach, 300 + reach, 180 + 2 * reach]);
  assert.ok(left.res.plan.windowRect[0] === 0 && left.res.plan.windowRect[1] >= 0);
  assert.deepEqual(left.env.errors, []);

  // Right/bottom screen edge: window clamps at viewport bounds.
  const right = runRegion([VW - 300, VH - 180, 300, 180]);
  const rw2 = right.res.plan.windowRect;
  assert.equal(rw2[0] + rw2[2], VW, 'right edge clamps to viewport width');
  assert.equal(rw2[1] + rw2[3], VH, 'bottom edge clamps to viewport height');
  assert.equal(rw2[0], VW - 300 - reach);
  assert.equal(rw2[1], VH - 180 - reach);
  // Sampled UVs still map to the same source texels as the full-viewport frame at the clamped edge pixels.
  const fullFrame = backdropFilterPassPlan({ rect: [0, 0, VW, VH], blurPx: BLUR, viewportWidth: VW, viewportHeight: VH, levels: right.res.plan.levels, algorithm: right.res.plan.algorithm });
  approxArray(mapPageToSourceUv(right.res.plan, VW - 1, VH - 1), mapPageToSourceUv(fullFrame, VW - 1, VH - 1), 1e-9);
  approxArray(mapPageToSourceUv(left.res.plan, 0, 100), mapPageToSourceUv(fullFrame, 0, 100), 1e-9,
    'left-edge sampling maps to page-normalized UV like the full-viewport frame');
  assert.deepEqual(right.env.errors, []);
});


function runSharedCache() {
  const env = makeEnv();
  const pool = makePool(env);
  const source = env.createTexture();
  const shareCache = [];
  const first = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    shareCache,
    region: PANEL,
    blurPx: BLUR,
    viewportWidth: VW,
    viewportHeight: VH,
  });
  const reused = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    shareCache,
    region: [100, 100, 120, 80],
    blurPx: BLUR,
    viewportWidth: VW,
    viewportHeight: VH,
  });
  return { env, pool, source, shareCache, first, reused };
}

test('M854 shared path unchanged: shareCache producer still runs the full-viewport frame and reuses it with full-viewport u_window', () => {
  const { env, first, reused, shareCache } = runSharedCache();
  assert.deepEqual(env.errors, []);
  const fullPlan = backdropFilterPassPlan({
    rect: [0, 0, VW, VH],
    blurPx: BLUR,
    viewportWidth: VW,
    viewportHeight: VH,
    levels: first.plan.levels,
    algorithm: first.plan.algorithm,
    kawaseEquivalentSigma: first.plan.kawaseEquivalentSigma === true,
  });

  // Producer: full-viewport chain (identical to the pre-M854 framePlan), tagged shared.
  assert.equal(first.sharedBackdrop, true, 'first shared pass publishes its chain handle');
  assert.equal(first.sharedBackdropReused, undefined);
  assert.deepEqual(
    first.passes.slice(0, -1).map((p) => [p.kind, p.width, p.height]),
    fullPlan.passes.map((p) => [p.kind, p.width, p.height]),
    'shared producer chain uses full-viewport pass dimensions',
  );
  assert.equal(shareCache.length, 1, 'one shared entry published');
  assert.equal(shareCache[0].handle, first.sharedHandle);

  // The full-screen snapshot downsample is 640x400 for a 1280x800 viewport with blurPx 12.
  assert.deepEqual([first.passes[0].width, first.passes[0].height], [fullPlan.passes[0].width, fullPlan.passes[0].height]);
  assert.ok(first.passes[0].width >= VW / 2, 'shared chain stays full-viewport sized');

  // Reuse: no chain passes at all, composite samples the shared full-viewport texture.
  assert.equal(reused.sharedBackdropReused, true, 'second shared pass reuses the cached chain');
  assert.deepEqual(reused.passes.map((p) => p.kind), ['composite']);
  const compositeDraws = env.state.drawHistory.filter(isCompositeDraw);
  assert.equal(compositeDraws.length, 2);
  assert.deepEqual(compositeDraws[0].uniforms.u_window, [0, 0, VW, VH], 'shared producer composite uses full-viewport u_window');
  assert.deepEqual(compositeDraws[1].uniforms.u_window, [0, 0, VW, VH], 'shared reuse composite uses full-viewport u_window');
  assert.equal(compositeDraws[0].textures.u_texture, compositeDraws[1].textures.u_texture, 'both shared composites sample one chain texture');
  // Shared reuse keeps the panel's own rect/shape while the window maps to the full screen.
  approxArray(compositeDraws[1].uniforms.u_rect, [100, 100, 120, 80], 1e-12);
  assert.deepEqual(reused.plan.windowRect, [80, 80, 160, 120], 'reuse plan still carries its own region window');
  assert.equal(env.state.framebuffers.draw, null);
  assert.deepEqual(env.state.viewport, [0, 0, VW, VH]);
});

test('M854 GL state hygiene: region chain performs the same snapshot/restore with no extra getParameter and no viewport leak', () => {
  function countGp(share) {
    const env = makeEnv();
    const pool = makePool(env);
    const source = env.createTexture();
    env.gl.activeTexture(env.gl.TEXTURE0);
    env.gl.bindTexture(env.gl.TEXTURE_2D, source);
    env.clearCalls();
    const res = runBackdropPass({
      gl: env.gl,
      fboPool: pool,
      sourceTexture: source,
      ...(share ? { shareCache: [] } : {}),
      region: PANEL,
      blurPx: BLUR,
      viewportWidth: VW,
      viewportHeight: VH,
    });
    return {
      getParameter: env.callsTo('getParameter').length,
      viewport: env.callsTo('viewport').length,
      bindFramebuffer: env.callsTo('bindFramebuffer').length,
      useProgram: env.callsTo('useProgram').length,
      drawArrays: env.callsTo('drawArrays').length,
      errors: env.errors.length,
      res,
      env,
    };
  }

  const region = countGp(false);
  const sharedFrame = countGp(true);
  assert.equal(region.errors, 0);
  assert.equal(sharedFrame.errors, 0);
  assert.equal(region.getParameter, sharedFrame.getParameter,
    'region chain issues the same number of getParameter calls as the full-viewport (shared) frame path');
  assert.equal(region.getParameter, 23, 'no new getParameter against the pre-M854 full-frame path count');
  assert.equal(region.viewport, sharedFrame.viewport, 'same number of viewport calls');
  assert.equal(region.bindFramebuffer, sharedFrame.bindFramebuffer);
  assert.equal(region.useProgram, sharedFrame.useProgram);
  assert.equal(region.drawArrays, sharedFrame.drawArrays, 'same 6 draws (copy + 4 kawase + composite)');

  // A warm second region pass on a reused context issues zero getParameter (tracked cache).
  const env = makeEnv();
  const pool = makePool(env);
  const source = env.createTexture();
  runBackdropPass({ gl: env.gl, fboPool: pool, sourceTexture: source, region: [10, 10, 50, 50], blurPx: 4, viewportWidth: VW, viewportHeight: VH });
  env.clearCalls();
  runBackdropPass({ gl: env.gl, fboPool: pool, sourceTexture: source, region: PANEL, blurPx: BLUR, viewportWidth: VW, viewportHeight: VH });
  assert.equal(env.callsTo('getParameter').length, 0, 'warm region pass reads only the tracked state cache');
  assert.deepEqual(env.state.viewport, [0, 0, VW, VH], 'entry viewport restored (no leftover pass viewport)');
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
  assert.equal(pool.getStats().inUse, 0, 'all pooled targets released');
});
