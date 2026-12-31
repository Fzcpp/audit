import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createElementFilterPass } from '../../src/air-composite/filter-exec.mjs';
import {
  createBackdropBlurPass,
  getSnapshotSourceMeta,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { backdropFilterPassPlan } from '../../src/air-composite/blur.mjs';
import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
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

// M1389: preceding cause of the clash +28px ghost header/badges and washed
// backdrop panels. The FBO pool buckets sizes to a 32px quantum, so a
// 1000x900 snapshot capture is allocated a 1024x928 pooled texture and the
// 1000x900 content is copied at texel (0, 0) (bottom-left anchored, rows
// 0..899; rows 900..927 are transparent bucket padding). Both the filter
// pass and the backdrop-blur wrapper previously mapped page/CSS regions over
// the padded size (928 instead of the 900px content), sampling 28px above
// the intended CSS row.
//
// Texture texel mapping used by these assertions (GL bottom-up v):
//   texelX = u * texW
//   topDownRow = (1 - v) * texH
// Content occupies top-down rows [padTop, padTop + contentHeight) with
// padTop = texH - contentHeight (28 for 1000x900 in 1024x928), so a content
// CSS y maps to texture top-down row padTop + y.

const VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
const CONTENT_W = 1000;
const CONTENT_H = 900;
const TEX_W = 1024;
const TEX_H = 928;
const PAD_TOP = TEX_H - CONTENT_H;

function makeEnv(width = VIEWPORT.width, height = VIEWPORT.height) {
  const env = createMockGL({ defaultViewportWidth: width, defaultViewportHeight: height });
  env.gl.viewport(0, 0, width, height);
  return env;
}

function makeBucketPool(env, options = {}) {
  return createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, ...options });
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

function contentUvRectFor(rect, { contentWidth, contentHeight, textureWidth, textureHeight }) {
  return [
    rect[0] / textureWidth,
    (contentHeight - (rect[1] + rect[3])) / textureHeight,
    (rect[0] + rect[2]) / textureWidth,
    (contentHeight - rect[1]) / textureHeight,
  ];
}

function mapWindowToContentUv(windowRect, contentWidth, contentHeight, textureWidth, textureHeight) {
  return contentUvRectFor(windowRect, { contentWidth, contentHeight, textureWidth, textureHeight });
}

function texelFromUv(uv, texW, texH) {
  return {
    left: uv[0] * texW,
    right: uv[2] * texW,
    topRow: (1 - uv[3]) * texH,
    bottomRow: (1 - uv[1]) * texH,
  };
}

function findUniformDraw(draws, predicate) {
  return draws.find((draw) => draw && draw.uniforms && predicate(draw.uniforms));
}

test('M1389 filter-exec: bucketed 1000x900 snapshot (1024x928) maps region UVs onto captured content rows, not 28px above', () => {
  const cases = [
    { label: 'dp-head band', region: [50, 660, 460, 112] },
    { label: 'mini-card img', region: [63, 698, 50, 59] },
  ];
  for (const { label, region } of cases) {
    const env = makeEnv();
    const pool = makeBucketPool(env);
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
    const item = makeFilterItem(region);
    const ctx = { viewport: VIEWPORT, filterItems: [item] };

    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true, `${label}: snapshot ok`);
    assert.equal(snap.sourceWidth, TEX_W, `${label}: pooled texture width`);
    assert.equal(snap.sourceHeight, TEX_H, `${label}: pooled texture height`);
    assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H], `${label}: unpadded capture bounds exposed`);
    assert.equal(snap.contentWidth, CONTENT_W, `${label}: content width exposed`);
    assert.equal(snap.contentHeight, CONTENT_H, `${label}: content height exposed`);

    const res = snap.present(ctx);
    assert.equal(res.ok, true, `${label}: present ok`);
    assert.deepEqual(env.errors, [], `${label}: no GL errors`);

    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.ok(draw && draw.uniforms && draw.uniforms.u_uvRect, `${label}: colour composite draw recorded`);
    const uv = draw.uniforms.u_uvRect;
    const expected = contentUvRectFor(region, {
      contentWidth: CONTENT_W,
      contentHeight: CONTENT_H,
      textureWidth: TEX_W,
      textureHeight: TEX_H,
    });
    approxArray(uv, expected, 1e-9, `${label}: UV rect samples the content texels`);

    const texel = texelFromUv(uv, TEX_W, TEX_H);
    approxEqual(texel.left, region[0], 1e-9, `${label}: left edge maps to CSS x`);
    approxEqual(texel.right, region[0] + region[2], 1e-9, `${label}: right edge maps to CSS x + w`);
    approxEqual(texel.topRow - PAD_TOP, region[1], 1e-9, `${label}: top row maps to CSS y (not y - 28)`);
    approxEqual(texel.bottomRow - PAD_TOP, region[1] + region[3], 1e-9, `${label}: bottom row maps to CSS y + h`);

    // The pre-fix formula divided by the padded 1024x928 texture; its
    // top-down row lands on `region.y` (CSS y - 28) instead of padTop + y.
    const legacyPaddedUv = [
      region[0] / TEX_W,
      1 - (region[1] + region[3]) / TEX_H,
      (region[0] + region[2]) / TEX_W,
      1 - region[1] / TEX_H,
    ];
    const legacyTopRow = texelFromUv(legacyPaddedUv, TEX_W, TEX_H).topRow;
    approxEqual(legacyTopRow, region[1], 1e-9, `${label}: legacy padded-height formula sampled 28px high`);
    assert.ok(Math.abs(texel.topRow - legacyTopRow) > 20, `${label}: fixed UV differs from the 28px-shifted legacy mapping`);

    snap.release();
    assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, `${label}: metadata released with the snapshot lease`);
    assert.equal(pool.getStats().inUse, 0, `${label}: zero leaked pool FBOs`);
    pass.dispose();
  }
});

test('M1389 filter-exec: exact-size snapshot and unregistered sourceTexture keep the legacy UV formula', () => {
  const region = [63, 698, 50, 59];
  const legacy = [
    region[0] / CONTENT_W,
    1 - (region[1] + region[3]) / CONTENT_H,
    (region[0] + region[2]) / CONTENT_W,
    1 - region[1] / CONTENT_H,
  ];

  {
    const env = makeEnv();
    const pool = makeBucketPool(env, { bucketSize: 1 });
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
    const item = makeFilterItem(region);
    const ctx = { viewport: VIEWPORT, filterItems: [item] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.sourceWidth, CONTENT_W, 'exact pool: width unpadded');
    assert.equal(snap.sourceHeight, CONTENT_H, 'exact pool: height unpadded');
    assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H]);
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    approxArray(draw.uniforms.u_uvRect, legacy, 1e-9, 'exact-size snapshot keeps legacy UV');
    snap.release();
    pass.dispose();
  }

  {
    const env = makeEnv();
    const pool = makeBucketPool(env, { bucketSize: 1 });
    const tex = env.createTexture();
    env.gl.bindTexture(GL.TEXTURE_2D, tex);
    env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, CONTENT_W, CONTENT_H);
    env.gl.bindTexture(GL.TEXTURE_2D, null);
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
    const item = makeFilterItem(region);
    const res = pass.composite(
      { viewport: VIEWPORT, plan: { items: [item] } },
      { sourceTexture: tex, sourceWidth: CONTENT_W, sourceHeight: CONTENT_H },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    approxArray(draw.uniforms.u_uvRect, legacy, 1e-9, 'unregistered sourceTexture keeps legacy UV');
    pass.dispose();
  }
});

test('M1389 backdrop-blur-pass: padded bucket snapshot maps copy/composite UVs onto content rows, not 28px above', () => {
  const region = [50, 20, 460, 112];
  const env = makeEnv();
  const pool = makeBucketPool(env);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeBackdropItem(region, { blur: 4 });
  const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };

  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(snap.sourceWidth, TEX_W);
  assert.equal(snap.sourceHeight, TEX_H);
  assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H]);
  assert.equal(snap.contentWidth, CONTENT_W);
  assert.equal(snap.contentHeight, CONTENT_H);

  const drawsBefore = env.state.drawHistory.length;
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  const draws = env.state.drawHistory.slice(drawsBefore);
  assert.ok(draws.length >= 2, 'copy/blur chain + composite draws recorded');

  const plan = backdropFilterPassPlan({
    rect: region,
    radius: 0,
    blurPx: 4,
    viewportWidth: CONTENT_W,
    viewportHeight: CONTENT_H,
  });
  const [wx, wy, ww, wh] = plan.windowRect;
  const expectedUv = mapWindowToContentUv(plan.windowRect, CONTENT_W, CONTENT_H, TEX_W, TEX_H);

  const copyDraw = draws[0];
  assert.ok(copyDraw.uniforms && copyDraw.uniforms.u_uvRect, 'first blur-chain draw is the source copy');
  approxArray(copyDraw.uniforms.u_uvRect, expectedUv, 1e-9, 'copy pass samples the content window UV');
  const copyTexel = texelFromUv(copyDraw.uniforms.u_uvRect, TEX_W, TEX_H);
  approxEqual(copyTexel.left, wx, 1e-9, 'copy window left maps to CSS x');
  approxEqual(copyTexel.right, wx + ww, 1e-9, 'copy window right maps to CSS x + w');
  approxEqual(copyTexel.topRow - PAD_TOP, wy, 1e-9, 'copy window top maps to CSS y (not y - 28)');
  approxEqual(copyTexel.bottomRow - PAD_TOP, wy + wh, 1e-9, 'copy window bottom maps to CSS y + h');

  const legacyPaddedUv = [
    wx / CONTENT_W,
    1 - (wy + wh) / CONTENT_H,
    (wx + ww) / CONTENT_W,
    1 - wy / CONTENT_H,
  ];
  const legacyTopRow = texelFromUv(legacyPaddedUv, TEX_W, TEX_H).topRow;
  assert.ok(Math.abs(legacyTopRow - copyTexel.topRow) > 20, 'rejects the legacy padded-height window shift (~28px)');

  const compositeDraw = draws[draws.length - 1];
  assert.ok(compositeDraw.uniforms && compositeDraw.uniforms.u_rect && compositeDraw.uniforms.u_window,
    'last blur draw is the composite-back');
  assert.deepEqual(compositeDraw.uniforms.u_rect, [region[0], region[1] + PAD_TOP, region[2], region[3]],
    'composite region uses the virtual padded frame');
  assert.deepEqual(compositeDraw.uniforms.u_window, [wx, wy + PAD_TOP, ww, wh],
    'composite window uses the virtual padded frame');
  assert.deepEqual(compositeDraw.viewport, [0, 0, CONTENT_W, TEX_H],
    'default-framebuffer composite covers the virtual frame height');
  assert.deepEqual(env.state.viewport, [0, 0, CONTENT_W, CONTENT_H], 'caller viewport restored after present');

  snap.release();
  assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null);
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M1389 backdrop-blur-pass: blur(0) composite on a padded snapshot samples content directly (no 28px shift)', () => {
  const region = [50, 20, 460, 112];
  const env = makeEnv();
  const pool = makeBucketPool(env);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeBackdropItem(region, { blur: 0 });
  const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };

  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  const drawsBefore = env.state.drawHistory.length;
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  const draws = env.state.drawHistory.slice(drawsBefore);
  const compositeDraw = draws[draws.length - 1];

  const plan = backdropFilterPassPlan({
    rect: region,
    radius: 0,
    blurPx: 0,
    viewportWidth: CONTENT_W,
    viewportHeight: CONTENT_H,
  });
  const [wx, wy, ww, wh] = plan.windowRect;
  approxArray(
    compositeDraw.uniforms.u_uvRect,
    mapWindowToContentUv(plan.windowRect, CONTENT_W, CONTENT_H, TEX_W, TEX_H),
    1e-9,
    'blur(0) composite samples the content window UV directly',
  );
  const texel = texelFromUv(compositeDraw.uniforms.u_uvRect, TEX_W, TEX_H);
  approxEqual(texel.topRow - PAD_TOP, wy, 1e-9, 'blur(0) window top maps to CSS y');
  approxEqual(texel.bottomRow - PAD_TOP, wy + wh, 1e-9, 'blur(0) window bottom maps to CSS y + h');
  assert.deepEqual(compositeDraw.uniforms.u_rect, [region[0], region[1] + PAD_TOP, region[2], region[3]]);
  assert.deepEqual(compositeDraw.uniforms.u_window, [wx, wy + PAD_TOP, ww, wh]);
  assert.deepEqual(compositeDraw.viewport, [0, 0, CONTENT_W, TEX_H]);
  assert.deepEqual(env.state.viewport, [0, 0, CONTENT_W, CONTENT_H]);

  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M1389 backdrop-blur-pass: exact-size textures and unregistered sourceTextures keep legacy UV behavior', () => {
  const region = [50, 20, 460, 112];
  const plan = backdropFilterPassPlan({
    rect: region,
    radius: 0,
    blurPx: 0,
    viewportWidth: CONTENT_W,
    viewportHeight: CONTENT_H,
  });
  const [wx, wy, ww, wh] = plan.windowRect;
  const legacyUv = [wx / CONTENT_W, 1 - (wy + wh) / CONTENT_H, (wx + ww) / CONTENT_W, 1 - wy / CONTENT_H];

  // 1000x900 without bucket padding (exact pool): content === texture.
  {
    const env = makeEnv();
    const pool = makeBucketPool(env, { bucketSize: 1 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    const item = makeBackdropItem(region, { blur: 0 });
    const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.sourceWidth, CONTENT_W);
    assert.equal(snap.sourceHeight, CONTENT_H);
    assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H]);
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    approxArray(draw.uniforms.u_uvRect, legacyUv, 1e-9, 'exact-size snapshot keeps legacy backdrop UV');
    assert.deepEqual(draw.uniforms.u_rect, [region[0], region[1], region[2], region[3]],
      'exact-size snapshot keeps the unshifted region');
    assert.deepEqual(draw.uniforms.u_window, [wx, wy, ww, wh], 'exact-size snapshot keeps the unshifted window');
    assert.deepEqual(draw.viewport, [0, 0, CONTENT_W, CONTENT_H], 'exact-size snapshot keeps the caller viewport');
    snap.release();
    assert.equal(pool.getStats().inUse, 0);
    pass.dispose();
  }

  // Exact multiple-of-32 viewport (1024x896) with the default bucket pool.
  {
    const exactW = 1024;
    const exactH = 896;
    const exactVp = { width: exactW, height: exactH, dpr: 1 };
    const env = makeEnv(exactW, exactH);
    const pool = makeBucketPool(env);
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    const item = makeBackdropItem(region, { blur: 0 });
    const ctx = { viewport: exactVp, backdropItems: [{ item, itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.sourceWidth, exactW, '1024x896 buckets to an exact 1024x896 handle');
    assert.equal(snap.sourceHeight, exactH, '1024x896 buckets to an exact 1024x896 handle');
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    const exactPlan = backdropFilterPassPlan({
      rect: region,
      radius: 0,
      blurPx: 0,
      viewportWidth: exactW,
      viewportHeight: exactH,
    });
    const [ewx, ewy, eww, ewh] = exactPlan.windowRect;
    const exactLegacyUv = [ewx / exactW, 1 - (ewy + ewh) / exactH, (ewx + eww) / exactW, 1 - ewy / exactH];
    approxArray(draw.uniforms.u_uvRect, exactLegacyUv, 1e-9, 'exact 1024x896 bucket keeps legacy UV');
    assert.deepEqual(draw.uniforms.u_rect, [region[0], region[1], region[2], region[3]]);
    assert.deepEqual(draw.viewport, [0, 0, exactW, exactH]);
    snap.release();
    pass.dispose();
  }

  // Manually supplied sourceTexture (no snapshot metadata) keeps the
  // viewport-sized legacy mapping even if its texture is padded.
  {
    const env = makeEnv();
    const pool = makeBucketPool(env);
    const tex = env.createTexture();
    env.gl.bindTexture(GL.TEXTURE_2D, tex);
    env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, TEX_W, TEX_H);
    env.gl.bindTexture(GL.TEXTURE_2D, null);
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    const item = makeBackdropItem(region, { blur: 0 });
    const drawsBefore = env.state.drawHistory.length;
    const res = pass.apply({ items: [item], viewport: VIEWPORT }, { sourceTexture: tex });
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draws = env.state.drawHistory.slice(drawsBefore);
    const compositeDraw = draws[draws.length - 1];
    approxArray(compositeDraw.uniforms.u_uvRect, legacyUv, 1e-9, 'unregistered sourceTexture keeps legacy backdrop UV');
    assert.deepEqual(compositeDraw.viewport, [0, 0, CONTENT_W, CONTENT_H], 'unregistered sourceTexture keeps caller viewport');
    pass.dispose();
  }
});

test('M1389 composite-pipeline forwarding: mixed snapshot.present carries padded content bounds to backdrop and filter passes', () => {
  const env = makeEnv();
  const pool = makeBucketPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const backdropItem = makeBackdropItem([50, 20, 460, 112], { blur: 0, nodeId: 31 });
  const filterItem = makeFilterItem([63, 698, 50, 59]);
  const ctx = {
    viewport: VIEWPORT,
    plan: { items: [backdropItem, filterItem] },
    packed: null,
    timestamp: 0,
    phase: 'pre-draw-snapshot',
    segmentIndex: 0,
    backdropItems: [{ item: backdropItem, itemIndex: 0 }],
    backdropBlurs: [backdropItem],
    filterItems: [{ item: filterItem, itemIndex: 1 }],
    filters: [filterItem],
  };

  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true, 'pipeline snapshot ok');
  assert.equal(snap.sourceWidth, TEX_W, 'pipeline forwards the pooled snapshot texture width');
  assert.equal(snap.sourceHeight, TEX_H, 'pipeline forwards the pooled snapshot texture height');

  const drawsBefore = env.state.drawHistory.length;
  const res = snap.present(ctx);
  assert.equal(res.ok, true, 'pipeline present ok');
  assert.equal(res.backdrop.appliedCount, 1, 'backdrop item applied');
  assert.equal(res.filterAppliedCount, 1, 'filter item applied');
  assert.deepEqual(env.errors, []);

  const draws = env.state.drawHistory.slice(drawsBefore);
  const backdropDraw = findUniformDraw(draws, (u) => u.u_rect !== undefined && u.u_window !== undefined);
  const filterDraw = findUniformDraw(draws, (u) => u.u_filterStepCount !== undefined);
  assert.ok(backdropDraw, 'backdrop composite draw recorded');
  assert.ok(filterDraw, 'filter composite draw recorded');

  const plan = backdropFilterPassPlan({
    rect: [50, 20, 460, 112],
    radius: 0,
    blurPx: 0,
    viewportWidth: CONTENT_W,
    viewportHeight: CONTENT_H,
  });
  approxArray(
    backdropDraw.uniforms.u_uvRect,
    mapWindowToContentUv(plan.windowRect, CONTENT_W, CONTENT_H, TEX_W, TEX_H),
    1e-9,
    'backdrop pass samples content rows through pipeline-forwarded snapshot fields',
  );
  approxArray(
    filterDraw.uniforms.u_uvRect,
    contentUvRectFor([63, 698, 50, 59], {
      contentWidth: CONTENT_W,
      contentHeight: CONTENT_H,
      textureWidth: TEX_W,
      textureHeight: TEX_H,
    }),
    1e-9,
    'filter pass samples content rows through pipeline-forwarded snapshot fields',
  );
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('M1389 composite-pipeline filter-only snapshot: element filter pass snapshot maps padded UVs on present', () => {
  const env = makeEnv();
  const pool = makeBucketPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const item = makeFilterItem([63, 698, 50, 59]);
  const ctx = {
    viewport: VIEWPORT,
    plan: { items: [item] },
    packed: null,
    timestamp: 0,
    filterItems: [{ item, itemIndex: 0 }],
  };
  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true, 'filter-only pipeline snapshot ok');
  assert.equal(snap.filterItemCount, 1);
  assert.equal(snap.sourceWidth, TEX_W);
  assert.equal(snap.sourceHeight, TEX_H);

  const drawsBefore = env.state.drawHistory.length;
  const res = snap.present(ctx);
  assert.equal(res.ok, true, 'filter-only present ok');
  assert.equal(res.filterAppliedCount, 1);
  assert.deepEqual(env.errors, []);

  const draws = env.state.drawHistory.slice(drawsBefore);
  const filterDraw = findUniformDraw(draws, (u) => u.u_filterStepCount !== undefined);
  assert.ok(filterDraw, 'filter composite draw recorded');
  approxArray(
    filterDraw.uniforms.u_uvRect,
    contentUvRectFor([63, 698, 50, 59], {
      contentWidth: CONTENT_W,
      contentHeight: CONTENT_H,
      textureWidth: TEX_W,
      textureHeight: TEX_H,
    }),
    1e-9,
    'filter-only snapshot present samples content rows',
  );
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('M1389 composite-pipeline backdrop-only snapshot: default executor copy pass samples padded snapshot content rows', () => {
  const env = makeEnv();
  const pool = makeBucketPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const item = makeBackdropItem([50, 20, 460, 112], { blur: 4 });
  const ctx = {
    viewport: VIEWPORT,
    plan: { items: [item] },
    packed: null,
    timestamp: 0,
    backdropItems: [{ item, itemIndex: 0 }],
    backdropBlurs: [item],
  };
  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true, 'backdrop-only pipeline snapshot ok');
  assert.equal(snap.sourceWidth, TEX_W);
  assert.equal(snap.sourceHeight, TEX_H);

  const drawsBefore = env.state.drawHistory.length;
  const res = snap.present(ctx);
  assert.equal(res.ok, true, 'backdrop-only present ok');
  assert.deepEqual(env.errors, []);

  const draws = env.state.drawHistory.slice(drawsBefore);
  assert.ok(draws.length >= 2, 'blur chain draws recorded');
  const plan = backdropFilterPassPlan({
    rect: [50, 20, 460, 112],
    radius: 0,
    blurPx: 4,
    viewportWidth: CONTENT_W,
    viewportHeight: CONTENT_H,
  });
  approxArray(
    draws[0].uniforms.u_uvRect,
    mapWindowToContentUv(plan.windowRect, CONTENT_W, CONTENT_H, TEX_W, TEX_H),
    1e-9,
    'backdrop-only snapshot.present copy pass samples content rows',
  );
  assert.deepEqual(env.state.viewport, [0, 0, CONTENT_W, CONTENT_H], 'viewport restored after pipeline present');
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('M1389 backdrop-blur-pass: padded snapshot shifts mask geometry into the virtual frame', () => {
  const region = [50, 20, 460, 112];
  const masks = [
    {
      label: 'circle',
      mask: { type: 'circle', center: [280, 76], radius: 48 },
      check: (uniforms) => approxArray(uniforms.u_maskData, [280, 76 + PAD_TOP, 48, 0], 1e-9,
        'circle centre shifted by bottom padding'),
    },
    {
      label: 'polygon',
      mask: { type: 'polygon', fillRule: 'evenodd', points: [[60, 30], [500, 30], [280, 120]] },
      check: (uniforms, env) => {
        assert.equal(uniforms.u_maskPointsTex, 1, 'polygon points sampled from the dedicated mask-point texture unit');
        assert.equal(uniforms.u_maskPointCount, 3);
        // M1476: polygon vertices upload as RGBA32F texels ([x, y, 0, 0] per
        // point); helpers.createMockGL has no texSubImage2D, so blur.mjs uses
        // the 9-arg texImage2D fallback whose data arg is recorded here.
        const uploads = env.callsTo('texImage2D');
        assert.ok(uploads.length >= 1, 'mask point data texture uploaded');
        const data = uploads[uploads.length - 1].args[8];
        approxArray(
          [data[0], data[1], data[4], data[5], data[8], data[9]],
          [60, 30 + PAD_TOP, 500, 30 + PAD_TOP, 280, 120 + PAD_TOP],
          1e-9,
          'polygon points shifted by bottom padding',
        );
      },
    },
  ];
  for (const { label, mask, check } of masks) {
    const env = makeEnv();
    const pool = makeBucketPool(env);
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
    const item = makeBackdropItem(region, { blur: 0, mask });
    const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true, `${label}: snapshot ok`);
    const res = snap.present(ctx);
    assert.equal(res.ok, true, `${label}: present ok`);
    assert.deepEqual(env.errors, [], `${label}: no GL errors`);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.deepEqual(draw.uniforms.u_rect, [region[0], region[1] + PAD_TOP, region[2], region[3]],
      `${label}: region shifted into the virtual frame`);
    check(draw.uniforms, env);
    snap.release();
    assert.equal(pool.getStats().inUse, 0, `${label}: zero leaked FBOs`);
    pass.dispose();
  }
});

test('M1389 backdrop-blur-pass: padded snapshot target-framebuffer composite lands at the real destination', () => {
  const region = [50, 20, 460, 112];
  const env = makeEnv();
  const targetFb = env.createFramebuffer();
  const targetTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, targetTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, CONTENT_W, CONTENT_H);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, targetFb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, targetTex, 0);
  env.gl.viewport(0, 0, CONTENT_W, CONTENT_H);
  const pool = makeBucketPool(env);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeBackdropItem(region, { blur: 0 });
  const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };

  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(snap.sourceWidth, TEX_W);
  assert.equal(snap.sourceHeight, TEX_H);
  const drawsBefore = env.state.drawHistory.length;
  const res = snap.present(ctx, { targetFramebuffer: targetFb });
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  const draws = env.state.drawHistory.slice(drawsBefore);
  const compositeDraw = draws[draws.length - 1];
  assert.equal(compositeDraw.framebuffer, targetFb, 'composite rendered into the explicit target framebuffer');
  assert.deepEqual(
    compositeDraw.viewport,
    [region[0], CONTENT_H - region[1] - region[3], region[2], region[3]],
    'targetOriginY compensation keeps the composite at the real destination',
  );
  assert.deepEqual(compositeDraw.uniforms.u_rect, [region[0], region[1] + PAD_TOP, region[2], region[3]],
    'target-framebuffer composite uses the virtual region frame');
  const plan = backdropFilterPassPlan({
    rect: region,
    radius: 0,
    blurPx: 0,
    viewportWidth: CONTENT_W,
    viewportHeight: CONTENT_H,
  });
  approxArray(
    compositeDraw.uniforms.u_uvRect,
    mapWindowToContentUv(plan.windowRect, CONTENT_W, CONTENT_H, TEX_W, TEX_H),
    1e-9,
    'target-framebuffer composite samples content rows',
  );
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});
