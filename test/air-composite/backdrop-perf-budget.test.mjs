import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildDualKawasePasses } from '../../src/air-composite/blur.mjs';

const VIEWPORT = [0, 0, 1280, 800];
const BLURS = [6, 10, 6, 10, 6, 8, 10];
const STEADY_START = 20;
const FRAMES = 120;

function makePanels() {
  const panels = [];
  for (let i = 0; i < 7; i += 1) {
    panels.push({
      kind: 8,
      role: 'backdrop-blur',
      nodeId: i + 1,
      bounds: [40 + (i % 3) * 400, 40 + Math.floor(i / 3) * 260, 260, 180],
      radius: 12,
      blur: BLURS[i],
      opacity: 1,
      clipRect: null,
    });
  }
  return panels;
}

// Animate the backdrop every frame: sub-pixel panel drift changes the snapped
// snapshot rect every frame, the exact condition that exposes pool-key churn.
function frameItems(panels, f) {
  return panels.map((p, i) => ({
    ...p,
    bounds: [
      p.bounds[0] + (f % 7) * 0.37,
      p.bounds[1] + Math.sin(f / 9 + i) * 3.4,
      p.bounds[2],
      p.bounds[3],
    ],
  }));
}

function measureRun({ explicitPool }) {
  const env = createMockGL({ defaultViewportWidth: 1280, defaultViewportHeight: 800 });
  env.gl.viewport(...VIEWPORT);
  const pool = explicitPool ? createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 }) : null;
  const pass = createBackdropBlurPass({ gl: env.gl, ...(pool ? { fboPool: pool } : {}) });
  const panels = makePanels();
  const perFrame = [];
  for (let f = 0; f < FRAMES; f += 1) {
    env.clearCalls();
    const res = pass.apply(frameItems(panels, f), { viewport: VIEWPORT });
    assert.equal(res.ok, true, res.message || 'apply failed');
    assert.deepEqual(env.errors, [], `frame ${f}: zero GL errors`);
    perFrame.push({
      createFramebuffer: env.callsTo('createFramebuffer').length,
      createTexture: env.callsTo('createTexture').length,
      deleteFramebuffer: env.callsTo('deleteFramebuffer').length,
      bindFramebuffer: env.callsTo('bindFramebuffer').length,
      drawArrays: env.callsTo('drawArrays').length,
      passCount: res.passCount,
    });
  }
  const steady = perFrame.slice(STEADY_START);
  const sum = (key) => steady.reduce((acc, entry) => acc + entry[key], 0);
  const perFrameAvg = (key) => sum(key) / steady.length;
  const last = pass.apply(frameItems(panels, FRAMES), { viewport: VIEWPORT });
  return {
    env,
    pool,
    pass,
    perFrame,
    steadyFrames: steady.length,
    createFramebufferPerFrame: perFrameAvg('createFramebuffer'),
    createTexturePerFrame: perFrameAvg('createTexture'),
    deleteFramebufferPerFrame: perFrameAvg('deleteFramebuffer'),
    bindFramebufferPerFrame: perFrameAvg('bindFramebuffer'),
    drawArraysPerFrame: perFrameAvg('drawArrays'),
    passCountPerFrame: perFrameAvg('passCount'),
    last,
  };
}

test('backdrop perf budget: 7 small-radius panels over 120 frames hold zero steady-state FBO/texture allocation (explicit + internal pool)', () => {
  for (const explicitPool of [true, false]) {
    const run = measureRun({ explicitPool });
    const label = explicitPool ? 'explicit pool' : 'internal pool';

    assert.equal(run.createFramebufferPerFrame, 0, `${label}: steady-state createFramebuffer per frame must be 0`);
    assert.equal(run.createTexturePerFrame, 0, `${label}: steady-state createTexture per frame must be 0`);
    assert.equal(run.deleteFramebufferPerFrame, 0, `${label}: steady-state deleteFramebuffer per frame must be 0`);
    // Allocation is bounded to the warm-up frames and never grows with frame count.
    const totalAllocations = run.perFrame.reduce((acc, entry) => acc + entry.createFramebuffer, 0);
    assert.ok(totalAllocations <= 16, `${label}: total createFramebuffer across 120 frames ${totalAllocations} must stay bounded`);
    for (let f = STEADY_START; f < FRAMES; f += 1) {
      assert.equal(run.perFrame[f].createFramebuffer, 0, `${label}: frame ${f} must not allocate an FBO`);
    }
    assert.equal(run.pass.stats.failures, 0, `${label}: zero pass failures`);
    if (run.pool) {
      assert.equal(run.pool.getStats().inUse, 0, `${label}: every acquired handle released`);
    } else {
      assert.equal(run.pass.fboPool.getStats().inUse, 0, `${label}: every acquired handle released`);
    }
  }
});

test('backdrop perf budget: 7 small-radius panels stay under the reduced offscreen blur-pass budget (baseline 5 chain passes/panel)', () => {
  const run = measureRun({ explicitPool: true });
  const panels = makePanels();
  // Per-panel budget: reduced chain (copy + down + up = 3 blur-chain passes + 1 composite = 4)
  // instead of the legacy 2-level pyramid (copy + 2 down + 2 up + composite = 6).
  assert.ok(run.passCountPerFrame <= 7 * 4,
    `7 panels passCount/frame ${run.passCountPerFrame} must be <= 28 (was 42 with the 2-level pyramid)`);
  assert.ok(run.drawArraysPerFrame <= 7 * 4,
    `7 panels drawArrays/frame ${run.drawArraysPerFrame} must be <= 28 (was 42)`);
  assert.ok(run.bindFramebufferPerFrame <= 7 * 18,
    `7 panels bindFramebuffer/frame ${run.bindFramebufferPerFrame} must be <= 126 (was 156 with the 2-level pyramid)`);

  const plan = run.last.items[0].result.plan;
  assert.deepEqual(plan.passes.map((p) => p.kind), ['copy', 'down', 'up'], 'small-radius kawase runs one down/up pair');
  assert.equal(plan.levels, 1, 'small-radius plan collapses to a single level');
  // CSS blur sigma contract is untouched: blurPx is still the device-px CSS radius.
  for (const item of run.last.items) {
    assert.equal(item.blurSigma, item.blurCss, `node ${item.nodeId}: blurSigma stays CSS px`);
    assert.equal(item.blurPx, item.blurCss);
    assert.equal(item.result.plan.blurPx, item.blurCss);
  }
  assert.ok(panels.every((p) => p.blur >= 6 && p.blur <= 12));
});

test('backdrop perf budget: 1-level equivalentSigma plan matches the default 2-level chain variance (same visual blur strength)', () => {
  // Variance model of the actual shader kernels in device px^2, matching
  // buildDualKawasePasses' offsets: down x-marginal {0:0.5, +-h:0.25} ->
  // 0.5*h^2; up x-marginal {0:2/12, +-s:4/12, +-2s:1/12} -> (16/12)*s^2;
  // copy 2:1 bilinear downsample -> 0.25. Each step samples the previous
  // step's output, whose texel size in device px is winW / prevOutW.
  const variance = (blurPx, levels, equivalentSigma, winW = 400) => {
    const halfW = Math.ceil(winW / 2);
    const chain = buildDualKawasePasses(blurPx, levels, { width: halfW, height: halfW }, { equivalentSigma });
    let v = 0.25;
    let prevOutW = halfW;
    for (const p of chain) {
      const devPerTexel = winW / prevOutW;
      const step = p.offset + 0.5;
      if (p.kind === 'down') {
        v += 0.5 * step * step * devPerTexel * devPerTexel;
      } else {
        v += (16 / 12) * step * step * devPerTexel * devPerTexel;
      }
      prevOutW = p.width;
    }
    return v;
  };
  for (const blurPx of [6, 8, 10, 12]) {
    const baseline = variance(blurPx, 2, false);
    const reduced = variance(blurPx, 1, true);
    assert.ok(Math.abs(reduced - baseline) / baseline < 1e-9,
      `blurPx=${blurPx}: 1-level equivalentSigma variance ${reduced} must equal 2-level ${baseline}`);
    const sigmaBaseline = Math.sqrt(baseline);
    const sigmaReduced = Math.sqrt(reduced);
    assert.ok(Math.abs(sigmaReduced - sigmaBaseline) < 1e-9, `blurPx=${blurPx}: effective sigma preserved`);
  }
  // Default (non-opt-in) planning is untouched for existing callers.
  const legacy = buildDualKawasePasses(8, 1, { width: 100, height: 100 });
  assert.equal(legacy.length, 2);
  assert.equal(legacy[0].offset, 0.5 + 0 * 0.5 * 1);
  assert.equal(legacy[1].offset, 0.5);
  // Explicit levels are never collapsed by the wrapper.
  const env = createMockGL({ defaultViewportWidth: 1280, defaultViewportHeight: 800 });
  env.gl.viewport(...VIEWPORT);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, levels: 2 });
  const res = pass.apply([{ ...makePanels()[0], blur: 8 }], { viewport: VIEWPORT });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].result.plan.passes.map((p) => p.kind), ['copy', 'down', 'down', 'up', 'up'],
    'explicit levels=2 keeps the full pyramid');
  // Gaussian algorithm keeps its 2-pass separable chain at any sigma.
  const gauss = pass.apply([{ ...makePanels()[0], blur: 8, algorithm: 'gaussian' }], { viewport: VIEWPORT });
  assert.equal(gauss.ok, true);
  assert.deepEqual(gauss.items[0].result.plan.passes.map((p) => p.kind), ['copy', 'gaussianH', 'gaussianV']);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  // blur(0) still skips the chain entirely.
  const zero = pass.apply([{ ...makePanels()[0], blur: 0 }], { viewport: VIEWPORT });
  assert.equal(zero.ok, true);
  assert.deepEqual(zero.items[0].result.passes.map((p) => p.kind), ['composite']);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(GL.TRIANGLE_STRIP, 0x0005);
});
