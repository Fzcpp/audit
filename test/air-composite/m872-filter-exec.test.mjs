import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const {
  createElementFilterPass,
  ELEMENT_FILTER_ERROR_CODES,
  ELEMENT_FILTER_PASS_ORDER,
  ELEMENT_FILTER_SKIP_REASONS,
  computeElementFilterRegion,
  collectFilterItems,
  isElementFilterItem,
} = await import(srcModuleUrl('filter-exec.mjs'));
const {
  createCompositePipeline,
  COMPOSITE_PIPELINE_ERROR_CODES,
  COMPOSITE_PIPELINE_PHASES,
} = await import(srcModuleUrl('composite-pipeline.mjs'));
const {
  createLayerCompositor,
  normalizeGroupFilter,
} = await import(srcModuleUrl('group-layer.mjs'));
const { computeDropShadowComposite, shaderSources } = await import(srcModuleUrl('blur.mjs'));
const indexModule = await import(srcModuleUrl('index.mjs'));

function setup(opts = {}) {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240, ...opts });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

function brightnessState() {
  return buildFilterState('brightness(1.5) grayscale(1)');
}

function makeFilterItem(overrides = {}) {
  const state = overrides.state !== undefined ? overrides.state : brightnessState();
  const { state: _s, ...rest } = overrides;
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.8,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: state && state.blurPx !== undefined ? state.blurPx : 0,
      blurPx: state && state.blurPx !== undefined ? state.blurPx : 0,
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

function lastDraw(env) {
  return env.state.drawHistory[env.state.drawHistory.length - 1];
}

test('m872: exports surface (pass, pipeline phase, group filter, index)', () => {
  assert.equal(typeof createElementFilterPass, 'function');
  assert.equal(indexModule.createElementFilterPass, createElementFilterPass);
  assert.equal(indexModule.ELEMENT_FILTER_ERROR_CODES, ELEMENT_FILTER_ERROR_CODES);
  assert.equal(indexModule.collectFilterItems, collectFilterItems);
  assert.equal(indexModule.computeElementFilterRegion, computeElementFilterRegion);
  assert.equal(indexModule.normalizeGroupFilter, normalizeGroupFilter);
  assert.ok(Object.isFrozen(ELEMENT_FILTER_ERROR_CODES));
  assert.deepEqual([...ELEMENT_FILTER_PASS_ORDER], [
    'snapshot-element-region', 'drop-shadow-composite', 'blur-chain', 'filter-color-composite',
  ]);
  assert.deepEqual([...COMPOSITE_PIPELINE_PHASES], [
    'before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present',
  ]);
  assert.equal(COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED,
    'ERR_AIR_COMPOSITE_PIPELINE_ELEMENT_FILTER_FAILED');
  assert.equal(RENDER_KIND.LAYER_QUAD, 9);
});

test('m872: item detection matches M851 LAYER_QUAD filter items and mirrors only', () => {
  const full = makeFilterItem();
  assert.equal(isElementFilterItem(full), true);
  assert.equal(isElementFilterItem({ kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', bounds: [0, 0, 10, 10], blur: 4 }), false);
  assert.equal(isElementFilterItem({ kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 10, 10] }), false);
  assert.equal(isElementFilterItem({ role: 'filter', steps: [] }), true, 'bare steps record');
  assert.equal(isElementFilterItem(null), false);
  const collected = collectFilterItems({ items: [{ kind: 1, rect: [0, 0, 5, 5] }, full] });
  assert.equal(collected.length, 1);
  assert.equal(collected[0].itemIndex, 1);
  const mirrors = collectFilterItems({
    filters: [{ nodeId: 7, itemIndex: 1, bounds: [100, 50, 80, 40], rect: [100, 50, 80, 40], blur: 0, opacity: 0.8, filterAlpha: 1 }],
  });
  assert.equal(mirrors.length, 1, 'plan.filters mirrors collect without items');
});

test('m872: colour-only filter composites with stepwise uniforms and no blur passes', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const item = makeFilterItem();
  const res = pass.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [item], viewport: { width: 320, height: 240, dpr: 1 } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.skippedCount, 0);
  assert.equal(res.passCount, 1, 'snapshot + single colour composite, no blur chain');
  assert.equal(res.drawCalls, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  const draw = lastDraw(env);
  assert.equal(draw.uniforms.u_filterStepCount, 2, 'brightness + grayscale steps uploaded');
  assert.equal(draw.uniforms.u_filterAlpha, 1);
  assert.equal(draw.uniforms.u_opacity, 0.8, 'element opacity multiplies once');
  assert.deepEqual(draw.uniforms.u_layerSizePx, [80, 40]);
  assert.deepEqual(draw.uniforms.u_contentOffsetPx, [0, 0]);
  assert.deepEqual(draw.uniforms.u_quadSizePx, [80, 40]);
  assert.deepEqual(draw.uniforms.u_viewport, [0, 0, 320, 240], 'parent viewport, not the element sub-rect');
  assert.deepEqual(draw.uniforms.u_matrix, [1, 0, 0, 0, 1, 0, 100, 50, 1]);
  const mats = draw.uniforms.u_filterMatrixData;
  assert.deepEqual(Array.from(mats.slice(0, 9)), [1.5, 0, 0, 0, 1.5, 0, 0, 0, 1.5], 'brightness diag');
  const expectedGray = [0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722];
  approxArray(Array.from(mats.slice(9, 18)), expectedGray, 1e-6, 'grayscale luma matrix (Float32 upload)');
  assert.equal(env.state.copyHistory.length, 1, 'element region snapshotted from live target');
  assert.equal(res.items[0].result.liveCanvas, true);
  assert.equal(res.items[0].result.snapshotFlushed, true);
});

test('m872: opacity() folds into u_filterAlpha exactly once (element opacity separate)', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const state = buildFilterState('opacity(0.5) brightness(2)');
  const item = makeFilterItem({ state, opacity: 0.8 });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  const draw = lastDraw(env);
  assert.equal(draw.uniforms.u_filterAlpha, 0.5);
  assert.equal(draw.uniforms.u_opacity, 0.8);
  assert.equal(draw.uniforms.u_filterStepCount, 1, 'opacity() is not a matrix step');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: blur() runs the kawase chain over the expanded extent', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const state = buildFilterState('contrast(1.2) blur(3px)');
  const item = makeFilterItem({ state, blur: 3, extra: [3, 0, 0, 0] });
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.blurPx, 3);
  assert.ok(geo.extent[2] > 80 && geo.extent[3] > 40, 'extent expanded by blur reach');
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.ok(res.passCount >= 5, `kawase copy+down/up chain ran (${res.passCount})`);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  const draw = lastDraw(env);
  assert.equal(draw.framebuffer, null, 'colour composite lands on the default target');
  assert.deepEqual(draw.uniforms.u_viewport, [0, 0, 320, 240]);
  assert.equal(draw.uniforms.u_filterStepCount, 1);
});

test('m872: gaussian algorithm is honoured by the element blur chain', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, algorithm: 'gaussian' });
  const state = buildFilterState('blur(2px)');
  const item = makeFilterItem({ state, blur: 2, extra: [2, 0, 0, 0] });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.algorithm, 'gaussian');
  assert.equal(res.passCount, 3, 'gaussian H+V + composite');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: drop-shadow (structured) paints a blurred silhouette below content', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  // Structured air-style drop-shadow record rides functions[].value via
  // buildFilterState record input (M851 adaptation shape).
  const state = buildFilterState({
    functions: [{ name: 'drop-shadow', value: { type: 'drop-shadow', offsetX: 2, offsetY: 5, blur: 6, color: { r: 0, g: 0, b: 0, a: 0.35 } } }],
  });
  const item = makeFilterItem({ state, opacity: 1 });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 1);
  assert.ok(res.passCount >= 3, 'shadow blur chain + shadow composite ran');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  const shadowDraws = env.state.drawHistory.filter((d) => d.uniforms.u_shadowColor !== undefined);
  assert.equal(shadowDraws.length, 1);
  assert.deepEqual(shadowDraws[0].uniforms.u_shadowColor, [0, 0, 0, 0.35]);
  assert.equal(shadowDraws[0].uniforms.u_shadowAlpha, 0.35, 'opacity 1 x color alpha premultiplied once in shader input');
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(geo.shadows, [{ dx: 2, dy: 5, blur: 6, color: [0, 0, 0, 0.35] }]);
  assert.ok(geo.extent[0] <= 100 && geo.extent[1] <= 50, 'extent covers the shadow footprint');
});

test('m872: drop-shadow (CSS string) parses lengths and rgba colour', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const state = buildFilterState('drop-shadow(2px 5px 6px rgba(0,0,0,0.35)) brightness(1.2)');
  const item = makeFilterItem({ state, opacity: 1 });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  const draw = lastDraw(env);
  assert.equal(draw.uniforms.u_filterStepCount, 1, 'brightness step runs above the shadow');
});

test('m872: JS drop-shadow reference is alpha-proportional (never a solid rect)', () => {
  assert.deepEqual(
    computeDropShadowComposite({ alpha: 0.5, color: [0, 0, 0, 1], shadowAlpha: 0.35 }),
    [0, 0, 0, 0.175],
  );
  assert.deepEqual(
    computeDropShadowComposite({ alpha: 0, color: [1, 0, 0, 1], shadowAlpha: 1 }),
    [0, 0, 0, 0],
  );
  const src = shaderSources.shadowFragment;
  assert.ok(src.includes('u_shadowColor') && src.includes('u_shadowAlpha'));
  assert.ok(src.includes('texture(u_texture'), 'shadow fragment samples source alpha');
});

test('m872: empty and clipped-out items skip per-item without failing the pass', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const good = makeFilterItem({ nodeId: 1 });
  const empty = makeFilterItem({ nodeId: 2, rect: [10, 10, 0, 30], bounds: [10, 10, 0, 30] });
  const clipped = makeFilterItem({ nodeId: 3, rect: [300, 220, 50, 30], bounds: [300, 220, 50, 30], clipRect: [0, 0, 100, 100] });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [empty, good, clipped] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.skippedCount, 2);
  assert.equal(res.items[0].reason, 'empty-bounds');
  assert.equal(res.items[2].reason, 'clipped-out');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: hostile filter descriptors fail closed before any GL work', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
  const hostile = makeFilterItem({
    state: {
      steps: [{ name: 'brightness', value: 2, matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0], alpha: 1 }],
      blurPx: 0,
      alpha: 1,
      functions: [],
      needsOffscreenPass: false,
      supported: true,
      unsupported: [],
    },
  });
  const drawsBefore = env.state.drawHistory.length;
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [hostile] } });
  assert.equal(res.ok, false);
  assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
  assert.equal(env.state.drawHistory.length, drawsBefore, 'no pass ran');
  assert.equal(pool.getStats().inUse, 0);
  assert.throws(
    () => createElementFilterPass({ gl: env.gl, fboPool: pool }).composite({
      viewport: { width: 320, height: 240, dpr: 1 },
      plan: { items: [hostile] },
    }),
    (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
  );
});

test('m872: group filter normalization (strings, states, alias, bounds)', () => {
  assert.equal(normalizeGroupFilter(undefined), null);
  assert.equal(normalizeGroupFilter('none'), null);
  assert.equal(normalizeGroupFilter({ kind: 'filter-steps', steps: [] }), null, 'empty steps collapse to identity');
  const fromString = normalizeGroupFilter('brightness(2)');
  assert.equal(fromString.stepCount, 1);
  assert.deepEqual(Array.from(fromString.matrices.slice(0, 9)), [2, 0, 0, 0, 2, 0, 0, 0, 2]);
  const state = buildFilterState('grayscale(1) opacity(0.5)');
  const fromState = normalizeGroupFilter(state);
  assert.equal(fromState.stepCount, 1);
  assert.equal(fromState.alpha, 0.5);
  const alias = { blur: 0, blurPx: 0, steps: state.steps, alpha: 0.5, filterAlpha: 0.5, state };
  assert.equal(normalizeGroupFilter(alias).alpha, 0.5, 'alias nested state wins');
  assert.equal(normalizeGroupFilter('blur(3px)').blurPx, 3);
  assert.throws(
    () => normalizeGroupFilter({ steps: Array.from({ length: 9 }, () => ({ matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0] })), alpha: 1 }),
    /exceed the group shader bound/,
  );
  assert.throws(
    () => normalizeGroupFilter({ steps: [{ matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1] }], alpha: 1 }),
  );
});

test('m872: group-layer uploads filter uniforms on both composite paths + isolation flag', () => {
  const { env, pool } = setup();
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const state = buildFilterState('brightness(1.5) opacity(0.6)');
  const filtered = comp.beginGroup({
    opacity: 1,
    bounds: [10, 20, 100, 60],
    filter: state,
    extent: [0, 10, 130, 90],
  });
  assert.equal(filtered.isolated, true, 'filter groups are isolated by construction');
  assert.equal(filtered.filter.stepCount, 1);
  assert.equal(filtered.filter.alpha, 0.6);
  assert.deepEqual(filtered.contentOffsetPx, [10, 10]);
  assert.deepEqual(filtered.quadSizePx, [130, 90]);
  assert.deepEqual(filtered.layerRect, { x: 0, y: 10, width: 130, height: 90 });
  const snap = comp.getStackSnapshot();
  assert.equal(snap[0].isolated, true);
  assert.equal(snap[0].filter.alpha, 0.6);
  const params = comp.endGroup(filtered);
  assert.equal(params.isolated, true);
  assert.equal(params.filter.alpha, 0.6);
  assert.deepEqual(params.contentOffsetPx, [10, 10]);
  assert.deepEqual(params.quadSizePx, [130, 90]);
  assert.deepEqual(params.layerSize, [130, 90], 'vertex quad spans the extent');
  assert.deepEqual(params.rect, [10, 20, 100, 60], 'content rect unchanged');
  const draw = lastDraw(env);
  assert.equal(draw.uniforms.u_filterStepCount, 1);
  assert.equal(draw.uniforms.u_filterAlpha, 0.6);
  assert.deepEqual(draw.uniforms.u_contentOffsetPx, [10, 10]);
  assert.deepEqual(draw.uniforms.u_quadSizePx, [130, 90]);
  assert.deepEqual(draw.uniforms.u_layerSizePx, [100, 60]);
  assert.deepEqual(env.errors, []);
  assert.equal(comp.getStats().filteredGroups, 1);
  assert.equal(pool.getStats().inUse, 0);

  // Unfiltered group after a filtered one must upload identity defaults (no stale tint).
  const plain = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  assert.equal(plain.isolated, false);
  comp.endGroup(plain);
  const plainDraw = lastDraw(env);
  assert.equal(plainDraw.uniforms.u_filterStepCount, 0);
  assert.equal(plainDraw.uniforms.u_filterAlpha, 1);
  assert.deepEqual(plainDraw.uniforms.u_contentOffsetPx, [0, 0]);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: nested CSS blend inside an isolated filtered parent snapshots the parent layer', () => {
  const { env, pool } = setup();
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const outer = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 200, 200],
    filter: 'brightness(1.2)',
  });
  assert.equal(outer.isolated, true);
  const inner = comp.beginGroup({ opacity: 1, bounds: [10, 10, 50, 50], blendMode: 'multiply' });
  env.state.copyHistory.length = 0;
  const innerParams = comp.endGroup(inner);
  assert.equal(env.state.copyHistory[0].readFramebuffer, outer.fboHandle.framebuffer,
    'isolated child blends against the parent layer only, never the root backdrop');
  assert.equal(innerParams.blendId, 1);
  comp.endGroup(outer);
  assert.equal(comp.getStats().filteredGroups, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: pipeline executes filter items in the element-filter phase (ordering)', () => {
  const { env, pool } = setup();
  const seq = [];
  const handle = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    layers: [
      { name: 'pre', phase: 'before-blur', run: () => { seq.push('before'); } },
      { name: 'after', phase: 'after-blur', run: (ctx) => { seq.push('after'); assert.ok(ctx.filterResult && ctx.filterResult.appliedCount === 1, 'filter result visible to after-blur layers'); } },
      { name: 'present', phase: 'present', run: () => { seq.push('present'); } },
    ],
  });
  const backdropItem = { kind: 8, role: 'backdrop-blur', nodeId: 1, bounds: [10, 10, 60, 40], rect: [10, 10, 60, 40], radius: [0, 0, 0, 0], blur: 4, opacity: 1, clipRect: null };
  const filterItem = makeFilterItem({ nodeId: 2 });
  const res = handle.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [backdropItem, filterItem] },
    timestamp: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1, 'backdrop applied count unchanged');
  assert.equal(res.filterAppliedCount, 1);
  assert.equal(res.filterResult.appliedCount, 1);
  assert.equal(res.elementFilter, res.filterResult);
  assert.equal(res.applied, true);
  assert.deepEqual(seq, ['before', 'after', 'present']);
  assert.deepEqual(res.phaseOrder, ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(handle.getStats().filterRuns, 1);
  assert.equal(handle.getStats().filterApplied, 1);
});

test('m872: pipeline filter-only plan is not a noop; empty plan stays noop', () => {
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const filterOnly = handle.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [makeFilterItem()] },
  });
  assert.equal(filterOnly.ok, true);
  assert.equal(filterOnly.noop, false);
  assert.equal(filterOnly.filterAppliedCount, 1);
  assert.equal(filterOnly.appliedCount, 0, 'backdrop count stays zero');
  assert.equal(filterOnly.applied, true, 'applied reflects either step');

  const callsBefore = env.calls.length;
  const empty = createCompositePipeline({ gl: env.gl, fboPool: pool })
    .composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [] } });
  assert.equal(empty.noop, true);
  assert.equal(empty.filterResult, null);
  assert.equal(env.calls.length, callsBefore, 'noop touches no GL (snapshot reads do not count as calls)');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: pipeline disabled element filter fails closed; hostile item fails closed', () => {
  const { env, pool } = setup();
  const disabled = createCompositePipeline({ gl: env.gl, fboPool: pool, elementFilter: false });
  assert.throws(
    () => disabled.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [makeFilterItem()] } }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED,
  );
  const returned = createCompositePipeline({ gl: env.gl, fboPool: pool, elementFilter: false, throwOnError: false })
    .composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [makeFilterItem()] } });
  assert.equal(returned.ok, false);
  assert.equal(returned.code, COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED);
  assert.equal(returned.filterResult, null);

  const hostile = makeFilterItem({
    state: {
      steps: [{ name: 'brightness', value: 2, matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0], alpha: 1 }],
      blurPx: 0, alpha: 1, functions: [], needsOffscreenPass: false, supported: true, unsupported: [],
    },
  });
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool, throwOnError: false });
  const res = handle.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [hostile] } });
  assert.equal(res.ok, false);
  assert.equal(res.code, COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m872: pipeline segment filterItems execute only that segment', () => {
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const itemA = makeFilterItem({ nodeId: 11 });
  const itemB = makeFilterItem({ nodeId: 12 });
  const res = handle.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [itemA, itemB] },
    filterItems: [{ item: itemB, itemIndex: 1 }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1, 'only the segment item ran');
  assert.equal(res.filterResult.items[0].nodeId, 12);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: pipeline filter-only snapshot present executes from the captured texture', () => {
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const item = makeFilterItem();
  const snap = handle.snapshot({
    viewport: { width: 320, height: 240, dpr: 1 },
    filterItems: [item],
    segmentIndex: 3,
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.itemCount, 0, 'no backdrop items in the segment');
  assert.equal(snap.filterItemCount, 1);
  const res = snap.present({ viewport: { width: 320, height: 240, dpr: 1 }, filterItems: [item] });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1);
  assert.equal(res.filterResult.items[0].result.snapshotSource, 'sourceTexture');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: direct pass snapshot present + dispose behaviour', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const item = makeFilterItem();
  const snap = pass.snapshot({ viewport: { width: 320, height: 240, dpr: 1 }, filterItems: [item] });
  assert.equal(snap.ok, true);
  assert.equal(snap.itemCount, 1);
  const res = snap.present({ viewport: { width: 320, height: 240, dpr: 1 }, filterItems: [item] });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.items[0].result.snapshotSource, 'sourceTexture');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
  assert.equal(pass.disposed, true);
  assert.throws(() => pass.composite({ viewport: [320, 240], plan: { items: [item] } }),
    (err) => err.code === ELEMENT_FILTER_ERROR_CODES.DISPOSED);
});

test('m872: custom blur executor receives snapshot texture opts and its texture is composited', () => {
  const { env, pool } = setup();
  const calls = [];
  const blurSpy = (opts) => {
    calls.push(opts);
    return { passCount: 2, drawCalls: 2, texture: opts.sourceTexture, uvRect: opts.uvRect };
  };
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, blur: blurSpy });
  const state = buildFilterState('blur(4px) brightness(1.1)');
  const item = makeFilterItem({ state, blur: 4, extra: [4, 0, 0, 0] });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].blurPx, 4);
  assert.equal(calls[0].nodeId, 7);
  assert.ok(calls[0].sourceTexture, 'executor received the snapshot texture');
  assert.equal(res.items[0].result.passCount, 3, '2 executor passes + final composite');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: M851-shaped plan end-to-end through the default pipeline (real pool)', () => {
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  assert.equal(typeof handle.elementFilterPass.composite, 'function');
  assert.equal(handle.filterPass, handle.elementFilterPass);
  const state = buildFilterState('brightness(1.5) grayscale(1) opacity(0.6)');
  const item = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [10, 20, 100, 50],
    bounds: [10, 20, 100, 50],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: state.blurPx, blurPx: state.blurPx, steps: state.steps, alpha: state.alpha,
      filterAlpha: state.filterAlpha, clampEachStep: true, stepCount: state.stepCount,
      needsOffscreenPass: state.needsOffscreenPass, supported: state.supported,
      unsupported: state.unsupported, state,
    },
  };
  const res = handle.composite({
    viewport: { width: 400, height: 300, dpr: 1 },
    plan: { items: [item], filters: [{ nodeId: 7, itemIndex: 0, bounds: [10, 20, 100, 50], rect: [10, 20, 100, 50], radius: [0, 0, 0, 0], blur: 0, opacity: 1, filterAlpha: 0.6, alpha: 0.6, supported: true, needsOffscreenPass: false }] },
    timestamp: 0,
  });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1);
  const draw = lastDraw(env);
  assert.equal(draw.uniforms.u_filterStepCount, 2);
  assert.equal(draw.uniforms.u_filterAlpha, 0.6);
  assert.equal(draw.uniforms.u_opacity, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  handle.dispose();
  assert.equal(handle.disposed, true);
});

test('m872: real M851 buildRenderPlan emission executes end-to-end (brightness/grayscale)', async () => {
  const rp = await import('../air-runtime/oracle/render-plan-oracle.mjs');
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const VP2 = { width: 400, height: 300, dpr: 1 };
  const child = { nodeType: 1, nodeId: 8, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const root = { nodeType: 1, nodeId: 7, tagName: 'DIV', parentNode: child, childNodes: [child], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], filter: [{ type: 'brightness', value: 1.5 }, { type: 'grayscale', value: 1 }] }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]);
  const plan = rp.buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || {},
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 50 }),
    viewport: VP2,
  });
  assert.deepEqual(plan.items.map((i) => i.role), ['background', 'filter', 'background']);
  const res = handle.composite({ viewport: VP2, plan, timestamp: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1);
  const draw = lastDraw(env);
  assert.equal(draw.uniforms.u_filterStepCount, 2);
  assert.equal(draw.uniforms.u_filterAlpha, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: real M851 drop-shadow emission executes with shadow composite', async () => {
  const rp = await import('../air-runtime/oracle/render-plan-oracle.mjs');
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const root = { nodeType: 1, nodeId: 9, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const styles = new Map([[root, {
    bgColor: [1, 0, 0, 1],
    filter: [{ type: 'drop-shadow', offsetX: 2, offsetY: 5, blur: 6, color: { r: 0, g: 0, b: 0, a: 0.35 } }],
  }]]);
  const plan = rp.buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || {},
    layoutOf: () => ({ x: 100, y: 50, width: 80, height: 40 }),
    viewport: { width: 320, height: 240, dpr: 1 },
  });
  const item = plan.items.find((i) => i.role === 'filter');
  assert.ok(item, 'M851 emits the filter item');
  assert.deepEqual(item.filterState.unsupported, ['drop-shadow']);
  const res = handle.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan, timestamp: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1);
  assert.equal(res.filterResult.items[0].shadowsApplied, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872: scrolled plan viewport shifts nothing for filter items (screen coords)', async () => {
  const rp = await import('../air-runtime/oracle/render-plan-oracle.mjs');
  const { env, pool } = setup();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const root = { nodeType: 1, nodeId: 7, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const styles = new Map([[root, { bgColor: [1, 0, 0, 1], filter: [{ type: 'brightness', value: 2 }] }]]);
  const plan = rp.buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || {},
    layoutOf: () => ({ x: 130, y: 70, width: 100, height: 50 }),
    viewport: { width: 400, height: 300, dpr: 1, scrollX: 30, scrollY: 20 },
  });
  const item = plan.items.find((i) => i.role === 'filter');
  assert.deepEqual(item.rect, [100, 50, 100, 50], 'M851 emits scroll-subtracted screen rect');
  const res = handle.composite({
    viewport: { width: 400, height: 300, dpr: 1, scrollX: 30, scrollY: 20 },
    plan,
    scrollX: 30,
    scrollY: 20,
    timestamp: 0,
  });
  assert.equal(res.ok, true);
  assert.equal(res.filterAppliedCount, 1);
  assert.deepEqual(res.filterResult.items[0].region, [100, 50, 100, 50], 'no double scroll shift');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

// ---------------------------------------------------------------------------
// M872 review round-1 P2 hardening (fix-then-merge follow-ups).
// ---------------------------------------------------------------------------

test('m872-p2-1: blur position in chain does not change execution (fixed pass order pin)', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const before = makeFilterItem({ state: buildFilterState('blur(3px) brightness(2)'), blur: 3, extra: [3, 0, 0, 0] });
  const after = makeFilterItem({ state: buildFilterState('brightness(2) blur(3px)'), blur: 3, extra: [3, 0, 0, 0] });
  const resBefore = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [before] } });
  const resAfter = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [after] } });
  assert.equal(resBefore.ok, true);
  assert.equal(resAfter.ok, true);
  assert.equal(resBefore.appliedCount, 1);
  assert.equal(resAfter.appliedCount, 1);
  assert.equal(
    resBefore.passCount,
    resAfter.passCount,
    'blur(3px) brightness(2) === brightness(2) blur(3px): fixed shadows -> blur -> colour order',
  );
  const drawBefore = lastDraw(env);
  assert.equal(drawBefore.uniforms.u_filterStepCount, 1);
  assert.deepEqual(drawBefore.uniforms.u_layerSizePx, [80, 40]);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-1: multiple blur() functions collapse into one summed blur stage (pin)', () => {
  const { env, pool } = setup();
  const state = buildFilterState('blur(2px) blur(3px) brightness(1.5)');
  assert.equal(state.blurPx, 5, 'filters.mjs sums blur() radii (G-E composition)');
  const item = makeFilterItem({ state, blur: 5, extra: [5, 0, 0, 0] });
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.blurPx, 5, 'geometry exposes the single summed radius');
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].result.blurPx, 5);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-1: drop-shadow + blur + brightness all precede colour composite (pin)', () => {
  const { env, pool } = setup();
  const state = buildFilterState(
    'brightness(1.5) blur(2px) drop-shadow(2px 3px 4px rgba(0,0,0,0.5))',
  );
  const item = makeFilterItem({ state, blur: 2, extra: [2, 0, 0, 0], opacity: 1 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 1);
  const shadowDrawIdx = env.state.drawHistory.findIndex((d) => d.uniforms.u_shadowColor !== undefined);
  const finalIdx = env.state.drawHistory.length - 1;
  assert.ok(shadowDrawIdx >= 0 && shadowDrawIdx < finalIdx, 'shadow composite precedes the colour composite');
  assert.equal(lastDraw(env).uniforms.u_filterStepCount, 1, 'brightness step in the final composite');
  assert.deepEqual([...ELEMENT_FILTER_PASS_ORDER], [
    'snapshot-element-region', 'drop-shadow-composite', 'blur-chain', 'filter-color-composite',
  ]);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-2: url() filter fails closed (skipped, never composited)', () => {
  const { env, pool } = setup();
  const state = buildFilterState('url(#f) brightness(2)');
  assert.equal(state.supported, false);
  assert.ok(state.unsupported.includes('url'));
  const item = makeFilterItem({ state });
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.skipped, true);
  assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(geo.blocked, true);
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const drawsBefore = env.state.drawHistory.length;
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true, 'per-item skip is not a pass failure');
  assert.equal(res.appliedCount, 0, 'surviving brightness step must NOT run');
  assert.equal(res.skippedCount, 1);
  assert.equal(res.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(res.items[0].unsupportedFilter, true);
  assert.deepEqual(res.items[0].unsupported, state.unsupported);
  assert.equal(env.state.drawHistory.length, drawsBefore, 'no snapshot/composite draw ran');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);

  // A stream mixing one url() item with one good item applies only the good one.
  const good = makeFilterItem({ nodeId: 8 });
  const mixed = pass.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [item, good] },
  });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.appliedCount, 1);
  assert.equal(mixed.skippedCount, 1);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-2: supported:false without drop-shadow-only unsupported also fails closed', () => {
  const { env, pool } = setup();
  const state = buildFilterState('brightness(1.5)');
  state.supported = false;
  state.unsupported = ['frobnicate'];
  const item = makeFilterItem({ state });
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.skipped, true);
  assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 0);
  assert.equal(res.skippedCount, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-2: drop-shadow-only unsupported still executes (documented exception)', () => {
  const { env, pool } = setup();
  // M1454: canonical string parsing now reports drop-shadow supported; the
  // drop-shadow-only unsupported exception remains for legacy structured
  // seats such as render-plan's buildElementFilterState output.
  const state = buildFilterState({
    functions: [
      { name: 'drop-shadow', value: { type: 'drop-shadow', offsetX: 2, offsetY: 5, blur: 6, color: { r: 0, g: 0, b: 0, a: 0.35 } } },
      { name: 'brightness', value: 1.2 },
    ],
    unsupported: ['drop-shadow'],
    supported: false,
  });
  assert.equal(state.supported, false, 'structured seat reports drop-shadow unsupported');
  assert.deepEqual(state.unsupported, ['drop-shadow']);
  const item = makeFilterItem({ state, opacity: 1 });
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.supported, false, 'descriptor-level supported stays false');
  assert.equal(geo.skipped, false, 'executor still runs the drop-shadow exception');
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.items[0].shadowsApplied, 1);
  assert.deepEqual(res.items[0].unsupported, ['drop-shadow']);
  assert.equal(lastDraw(env).uniforms.u_filterStepCount, 1, 'brightness step runs above the shadow');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-2: colour chain longer than 8 steps fails closed (truncated steps never run)', () => {
  const { env, pool } = setup();
  const chain = Array.from({ length: 9 }, () => 'brightness(1.1)').join(' ');
  const state = buildFilterState(chain);
  assert.equal(state.truncated, true);
  assert.equal(state.supported, false);
  assert.ok(state.unsupported.includes('chain>8'));
  assert.equal(state.steps.length, 8, 'builder caps at FILTER_MAX_OPS');
  const item = makeFilterItem({ state });
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.skipped, true);
  assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.FILTER_CHAIN_TOO_LONG);
  assert.equal(geo.chainTooLong, true);
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const drawsBefore = env.state.drawHistory.length;
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 0, 'first-8 truncated steps must not silently execute');
  assert.equal(res.skippedCount, 1);
  assert.equal(res.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.FILTER_CHAIN_TOO_LONG);
  assert.equal(env.state.drawHistory.length, drawsBefore);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-2: exactly 8 colour steps still execute', () => {
  const { env, pool } = setup();
  const chain = Array.from({ length: 8 }, () => 'brightness(1.1)').join(' ');
  const state = buildFilterState(chain);
  assert.equal(state.truncated, false);
  assert.equal(state.supported, true);
  assert.equal(state.stepCount, 8);
  const item = makeFilterItem({ state });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(lastDraw(env).uniforms.u_filterStepCount, 8);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-4: group-layer fragment documents the u_filterAlpha custom-program contract', () => {
  const src = shaderSources.groupLayerFragment;
  assert.ok(src.includes('uniform float u_filterAlpha'), 'shader declares u_filterAlpha');
  assert.ok(src.includes('CUSTOM-PROGRAM CONTRACT'), 'contract note present in shader source');
  assert.ok(src.includes('MUST'), 'hosts told to upload identity 1');
  assert.ok(src.includes('u_filterAlpha = 1'), 'identity upload value named');
  assert.ok(src.includes('0.0'), 'zero-default hazard documented');
});

test('m872-p2-4: custom options.program compiled from groupLayerFragment receives u_filterAlpha upload', async () => {
  const { env, pool } = setup();
  const { createCompositePrograms } = await import(srcModuleUrl('blur.mjs'));
  const programs = createCompositePrograms(env.gl);
  assert.ok(programs.groupLayer, 'default groupLayer program compiles under mock GL');
  // Host supplies its OWN program built from the same shader sources — the
  // compositor must still upload u_filterAlpha (identity 1 when unfiltered,
  // folded opacity() when filtered) or the group would blank at the GLSL
  // 0.0 uniform default.
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, program: programs.groupLayer });
  const plain = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  comp.endGroup(plain);
  assert.equal(lastDraw(env).uniforms.u_filterAlpha, 1, 'identity upload for unfiltered custom program');
  assert.equal(lastDraw(env).uniforms.u_filterStepCount, 0);
  const filtered = comp.beginGroup({
    opacity: 1,
    bounds: [10, 10, 40, 40],
    filter: 'brightness(1.5) opacity(0.5)',
  });
  comp.endGroup(filtered);
  assert.equal(lastDraw(env).uniforms.u_filterAlpha, 0.5, 'folded opacity() uploaded to custom program');
  assert.equal(lastDraw(env).uniforms.u_filterStepCount, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-5: two drop-shadows composite in order with no pool leak', () => {
  const { env, pool } = setup();
  const state = buildFilterState(
    'drop-shadow(2px 3px 4px rgba(255,0,0,0.6)) drop-shadow(-3px 5px 2px rgba(0,0,255,0.4)) brightness(1.1)',
  );
  const item = makeFilterItem({ state, opacity: 1 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 2, 'both shadows painted');
  const shadowDraws = env.state.drawHistory.filter((d) => d.uniforms.u_shadowColor !== undefined);
  assert.equal(shadowDraws.length, 2, 'one silhouette draw per shadow');
  assert.deepEqual(shadowDraws[0].uniforms.u_shadowColor, [1, 0, 0, 0.6], 'first-listed shadow paints first');
  assert.deepEqual(shadowDraws[1].uniforms.u_shadowColor, [0, 0, 1, 0.4], 'second shadow paints second');
  assert.equal(lastDraw(env).uniforms.u_filterStepCount, 1, 'content composite runs last');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'prior shadow handle released explicitly, no leak');
});

test('m872-p2-5: two-shadow chain stays leak-free on the blur-chain path', () => {
  const { env, pool } = setup();
  const state = buildFilterState({
    functions: [
      { name: 'drop-shadow', value: { type: 'drop-shadow', offsetX: 4, offsetY: 6, blur: 8, color: { r: 0, g: 0, b: 0, a: 0.5 } } },
      { name: 'drop-shadow', value: { type: 'drop-shadow', offsetX: -4, offsetY: 2, blur: 3, color: { r: 10, g: 20, b: 30, a: 0.25 } } },
    ],
  });
  const item = makeFilterItem({ state, opacity: 1 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 2);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'intermediate shadow blur handles released, main snapshot released in finally');
});

test('m872-p2-A: normalizeGroupFilter / beginGroup fail closed on unsupported + truncated chains', () => {
  // url(): mixed chain must throw before any FBO acquire (never composite surviving steps).
  assert.throws(() => normalizeGroupFilter('url(#f) brightness(2)'), RangeError);
  assert.throws(() => normalizeGroupFilter(buildFilterState('url(#f) brightness(2)')), /unsupported filter/);
  // Unknown function name.
  assert.throws(() => normalizeGroupFilter('frobnicate(2) brightness(1.5)'), /unsupported filter/);
  const unknown = buildFilterState('brightness(1.5)');
  unknown.supported = false;
  unknown.unsupported = ['frobnicate'];
  assert.throws(() => normalizeGroupFilter(unknown), /unsupported filter/);
  // supported:false with empty unsupported list (pass-path parity: blocked).
  const bareUnsupported = buildFilterState('brightness(1.5)');
  bareUnsupported.supported = false;
  bareUnsupported.unsupported = [];
  assert.throws(() => normalizeGroupFilter(bareUnsupported), /unsupported filter/);
  // Chain > 8: truncated flag, `chain>8` label, and hand-built 9-step descriptors all throw.
  const chain9 = Array.from({ length: 9 }, () => 'brightness(1.1)').join(' ');
  assert.equal(buildFilterState(chain9).truncated, true);
  assert.throws(() => normalizeGroupFilter(chain9), /chain exceeds the 8-step/);
  assert.throws(() => normalizeGroupFilter(buildFilterState(chain9)), /chain exceeds the 8-step/);
  const hand9 = {
    steps: Array.from({ length: 9 }, () => ({
      name: 'brightness', value: 1.1, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0], alpha: 1,
    })),
    alpha: 1,
  };
  assert.throws(() => normalizeGroupFilter(hand9), /exceed the group shader bound/);
  // Exactly-8 chains still normalize.
  const d8 = normalizeGroupFilter(Array.from({ length: 8 }, () => 'brightness(1.1)').join(' '));
  assert.equal(d8.stepCount, 8);
  // Canonical CSS parsing (M1454) reports drop-shadow supported; legacy
  // structured drop-shadow-only unsupported descriptors remain the documented
  // exception (no colour step executes for drop-shadow at group layer).
  const shadowState = buildFilterState('drop-shadow(2px 5px 6px rgba(0,0,0,0.35)) brightness(1.2)');
  assert.equal(shadowState.supported, true);
  assert.deepEqual(shadowState.unsupported, []);
  const dShadow = normalizeGroupFilter(shadowState);
  assert.equal(dShadow.stepCount, 1);
  assert.deepEqual(dShadow.unsupported, []);
  assert.equal(normalizeGroupFilter('drop-shadow(2px 5px 6px rgba(0,0,0,0.35))'), null);
  const legacyShadow = buildFilterState({
    functions: [
      { name: 'drop-shadow', value: { type: 'drop-shadow', offsetX: 2, offsetY: 5, blur: 6, color: { r: 0, g: 0, b: 0, a: 0.35 } } },
      { name: 'brightness', value: 1.2 },
    ],
    unsupported: ['drop-shadow'],
    supported: false,
  });
  const legacyNormalized = normalizeGroupFilter(legacyShadow);
  assert.equal(legacyNormalized.stepCount, 1);
  assert.deepEqual(legacyNormalized.unsupported, ['drop-shadow']);

  // beginGroup path: throws BEFORE acquiring an FBO (pool stays empty, stack empty).
  const { pool } = setup();
  const comp = createLayerCompositor({ gl: setup().env.gl, fboPool: pool });
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], filter: 'url(#f) brightness(2)' }),
    /unsupported filter/,
  );
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('m872-p2-B: bare plan.filters mirror self-declaring unsupported fails closed (no composite)', () => {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const mirror = {
    nodeId: 7, itemIndex: 0, bounds: [100, 50, 80, 40], rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0], blur: 2, opacity: 1, filterAlpha: 1, alpha: 1,
    supported: false, unsupported: ['url'], needsOffscreenPass: true,
  };
  assert.equal(isElementFilterItem(mirror), true, 'bare mirror is detected');
  const geo = computeElementFilterRegion(mirror, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.skipped, true, 'mirror-only unsupported chain skips instead of blur-compositing');
  assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(geo.supported, false);
  assert.deepEqual(geo.unsupported, ['url']);
  const drawsBefore = env.state.drawHistory.length;
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { filters: [mirror] } });
  assert.equal(res.ok, true, 'per-item skip is not a pass failure');
  assert.equal(res.appliedCount, 0);
  assert.equal(res.skippedCount, 1);
  assert.equal(res.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.deepEqual(env.state.drawHistory.length, drawsBefore, 'no snapshot/composite draw ran');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);

  // Supported mirror with no unsupported field still runs (degrade path intact).
  const goodMirror = {
    nodeId: 8, itemIndex: 1, bounds: [10, 10, 40, 40], rect: [10, 10, 40, 40],
    radius: [0, 0, 0, 0], blur: 1, opacity: 1, filterAlpha: 1, alpha: 1,
    supported: true, needsOffscreenPass: true,
  };
  const goodRes = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { filters: [goodMirror] } });
  assert.equal(goodRes.ok, true);
  assert.equal(goodRes.appliedCount, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});
