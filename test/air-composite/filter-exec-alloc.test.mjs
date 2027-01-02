// M798: filter-exec hotpath allocation regression — indexed loops over filter
// items/steps, no per-pass descriptor/temp-array churn, pinned GL pass order
// and uniforms. Pure Node (mock GL), no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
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
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const {
  createElementFilterPass,
  extractFilterSegmentItems,
  ELEMENT_FILTER_PASS_ORDER,
} = await import(srcModuleUrl('filter-exec.mjs'));
const { buildDualKawasePasses, buildSeparableKernelUpload } = await import(srcModuleUrl('blur.mjs'));

const VIEWPORT = { width: 320, height: 240, dpr: 1 };

function makeItem(filter, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter,
    opacity: 1,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 1],
    ...overrides,
  };
}

function setup(factory = {}) {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, ...factory });
  return { env, pool, pass };
}

function copyDraws(env, from = 0) {
  return env.state.drawHistory.slice(from).map((draw) => {
    const uniforms = {};
    for (const [key, value] of Object.entries(draw.uniforms)) {
      uniforms[key] = Array.isArray(value) ? value.slice() : value;
    }
    return { framebuffer: draw.framebuffer, viewport: draw.viewport.slice(), uniforms };
  });
}

function runPlan(pass, env, items, extra = {}) {
  const from = env.state.drawHistory.length;
  const res = pass.composite({ viewport: VIEWPORT, plan: { items }, ...extra });
  return { res, draws: copyDraws(env, from) };
}

function assertArrayClose(actual, expected, eps, label) {
  assert.ok(Array.isArray(actual), `${label}: expected array, got ${typeof actual}`);
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

test('M798: extractFilterSegmentItems unwraps/compacts with indexed loops in input order', () => {
  const a = { nodeId: 1 };
  const b = { nodeId: 2 };
  const c = { nodeId: 3 };
  assert.deepEqual(extractFilterSegmentItems({}, {
    filterItems: [{ item: a, itemIndex: 4 }, null, b, undefined, { item: c }, 0, false, ''],
  }), [a, b, c]);
  assert.deepEqual(extractFilterSegmentItems({ filterItems: [{ item: b }, null, a, 0] }, {}), [b, a]);
  assert.deepEqual(extractFilterSegmentItems({ filters: [a, null, b, undefined, c] }, {}), [a, b, c]);
  assert.deepEqual(extractFilterSegmentItems({}, { filters: [null, 0, a, '', c] }), [a, c]);
  assert.equal(extractFilterSegmentItems({ items: [a], filters: [a] }, {}), null);
});

test('M798: mixed identity/colour/blur plan keeps item order and bit-identical draws across runs', () => {
  const { env, pool, pass } = setup();
  const items = [
    makeItem('blur(6px)', { nodeId: 11 }),
    makeItem('brightness(0.5)', { nodeId: 12 }),
    makeItem('brightness(1)', { nodeId: 13 }),
    makeItem('blur(4px)', { nodeId: 14 }),
  ];
  const first = runPlan(pass, env, items);
  assert.equal(first.res.ok, true);
  assert.equal(first.res.itemCount, 4);
  assert.equal(first.res.count, 4);
  assert.deepEqual(first.res.items.map((entry) => entry.nodeId), [11, 12, 13, 14]);
  assert.deepEqual(ELEMENT_FILTER_PASS_ORDER, [
    'snapshot-element-region',
    'drop-shadow-composite',
    'blur-chain',
    'filter-color-composite',
  ]);
  assert.deepEqual(first.res.passOrder, [...ELEMENT_FILTER_PASS_ORDER]);
  assert.ok(first.draws.length > 0, 'plan drew offscreen passes');
  assert.equal(first.res.identityCount, 1, 'brightness(1) takes the identity fast path');
  const firstBlur = first.res.items[0];
  const lastBlur = first.res.items[3];
  assert.ok(firstBlur.result && firstBlur.result.blurPx > 0, 'first blur item result present');
  assert.ok(lastBlur.result && lastBlur.result.blurPx > 0, 'last blur item result present');
  assert.ok(Math.abs(firstBlur.result.blurPx / lastBlur.result.blurPx - 1.5) < 1e-9, 'blur radii stay proportional (6px vs 4px)');
  assert.ok(firstBlur.passCount > 0 && lastBlur.passCount > 0, 'blur items executed passes');
  const second = runPlan(pass, env, items);
  assert.equal(second.res.ok, true);
  assert.deepEqual(second.draws, first.draws, 'repeated plan produces bit-identical uniforms/viewports');
  assert.equal(pool.getStats().inUse, 0, 'all intermediate handles released');
  assert.deepEqual(env.errors, []);
});

test('M798: gaussian blur keeps H then V pass order and constant u_step arrays', () => {
  const { env, pool, pass } = setup({ algorithm: 'gaussian' });
  const item = makeItem('blur(4px)', { nodeId: 21 });
  const { res, draws } = runPlan(pass, env, [item]);
  assert.equal(res.ok, true);
  assert.equal(res.algorithm, 'gaussian');
  assert.ok(res.items[0].result && res.items[0].result.blurPx > 0, 'gaussian item result present');
  const blurDraws = draws.filter((d) => d.uniforms.u_weights !== undefined);
  assert.equal(blurDraws.length, 2, 'gaussian chain has exactly H and V draws');
  assert.deepEqual(blurDraws[0].uniforms.u_step, [1, 0], 'horizontal gaussian steps along X');
  assert.deepEqual(blurDraws[1].uniforms.u_step, [0, 1], 'vertical gaussian steps along Y');
  assert.ok(blurDraws[0].uniforms.u_weights.length === blurDraws[1].uniforms.u_weights.length);
  assert.ok(blurDraws[0].uniforms.u_radius >= 1);
  const rw = res.items[0].result.region[2];
  const rh = res.items[0].result.region[3];
  const blurPx = res.items[0].result.blurPx;
  const sigma = blurPx / 2;
  const radiusCap = Math.min(64, Math.ceil(sigma * 3));
  const refWeights = buildSeparableKernelUpload(sigma, radiusCap);
  const refRadius = Math.min(64, Math.max(1, (refWeights.length - 1) >> 1));
  for (const d of blurDraws) {
    assertArrayClose(d.uniforms.u_weights, Array.from(refWeights), 1e-7, 'u_weights');
    assert.equal(d.uniforms.u_radius, refRadius);
    assertArrayClose(d.uniforms.u_texelSize, [1 / Math.max(1, rw), 1 / Math.max(1, rh)], 1e-12, 'u_texelSize');
  }
  const second = runPlan(pass, env, [item]);
  assert.deepEqual(second.draws, draws, 'repeated gaussian run is identical');
  for (const d of second.draws) {
    if (Array.isArray(d.uniforms.u_step)) d.uniforms.u_step[0] = -7;
  }
  const third = runPlan(pass, env, [item]);
  assert.deepEqual(third.draws, draws, 'mutating recorded u_step copies leaves the constants intact');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M798: shadow, blur and composite pass order and GL uniforms stay pinned', () => {
  const { env, pool, pass } = setup();
  const item = makeItem('drop-shadow(5px 3px 2px rgba(0, 0, 0, 0.5)) blur(4px)', { nodeId: 31 });
  const { res, draws } = runPlan(pass, env, [item]);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.deepEqual(res.passOrder, [
    'snapshot-element-region',
    'drop-shadow-composite',
    'blur-chain',
    'filter-color-composite',
  ]);
  const itemResult = res.items[0];
  assert.equal(itemResult.shadowsApplied, 1, 'one drop-shadow draw');
  assert.ok(itemResult.result && itemResult.result.blurPx > 0, 'content blur executed');
  const region = itemResult.result.region;
  const rx = region[0];
  const ry = region[1];
  const rw = region[2];
  const rh = region[3];
  const offsets = [];
  const shadowDraws = [];
  for (let i = 0; i < draws.length; i += 1) {
    const u = draws[i].uniforms;
    if (u.u_offset !== undefined) offsets.push(i);
    if (u.u_shadowAlpha !== undefined) shadowDraws.push(i);
  }
  assert.equal(shadowDraws.length, 1, 'single shadow composite draw');
  const shadowIndex = shadowDraws[0];
  const halfW = Math.max(1, Math.ceil(rw / 2));
  const halfH = Math.max(1, Math.ceil(rh / 2));
  const shadowChain = buildDualKawasePasses(2, 1, { width: halfW, height: halfH }, { equivalentSigma: true }).length;
  const contentChain = buildDualKawasePasses(itemResult.result.blurPx, 2, { width: halfW, height: halfH }).length;
  assert.ok(shadowChain === 2 && contentChain >= 4, '1-level eq shadow chain + multi-pass content kawase chain');
  assert.equal(offsets.length, shadowChain + contentChain, 'shadow + content kawase offset draws');
  assert.equal(offsets.filter((i) => i < shadowIndex).length, shadowChain, 'shadow blur chain runs before the shadow draw');
  assert.equal(offsets.filter((i) => i > shadowIndex).length, contentChain, 'content blur chain runs after the shadow draw');
  assert.equal(draws.length, shadowChain + contentChain + 2 + 2, '2 copy + offset draws + shadow + composite');
  for (let i = 0; i < offsets.length; i += 1) {
    assert.notEqual(draws[offsets[i]].framebuffer, null, 'blur passes draw into offscreen FBOs');
  }
  const shadowDraw = draws[shadowIndex];
  assert.equal(shadowDraw.framebuffer, null, 'shadow composite draws to the target framebuffer');
  assert.deepEqual(shadowDraw.viewport, [rx + 5, 240 - ry - rh - 3, rw, rh], 'shadow viewport offsets by dx/dy');
  assert.ok(Math.abs(shadowDraw.uniforms.u_shadowAlpha - 0.5) < 1e-9, 'u_shadowAlpha folds opacity x filterAlpha x shadow alpha');
  assert.deepEqual(shadowDraw.uniforms.u_shadowColor, [0, 0, 0, 0.5]);
  const composite = draws[draws.length - 1];
  assert.equal(composite.framebuffer, null, 'final composite draws to the target framebuffer');
  const cu = composite.uniforms;
  assert.equal(cu.u_filterStepCount, 0);
  assert.equal(cu.u_filterAlpha, 1);
  assert.equal(cu.u_opacity, 1);
  assert.deepEqual(cu.u_viewport, [0, 0, 320, 240]);
  assert.deepEqual(cu.u_radius, [0, 0, 0, 0]);
  assert.deepEqual(cu.u_quadSizePx, [rw, rh]);
  assert.deepEqual(cu.u_matrix, [1, 0, 0, 0, 1, 0, rx, ry, 1]);
  const content = itemResult.result.contentRect;
  assert.deepEqual(cu.u_layerSizePx, [content[2], content[3]]);
  assert.deepEqual(cu.u_contentOffsetPx, [content[0] - rx, content[1] - ry]);
  assert.equal(cu.u_filterMatrixData.length, 72);
  assert.ok(cu.u_filterMatrixData.every((v) => v === 0));
  assert.equal(cu.u_filterOffsetData.length, 24);
  assert.ok(cu.u_filterOffsetData.every((v) => v === 0));
  const second = runPlan(pass, env, [item]);
  assert.equal(second.res.ok, true);
  assert.deepEqual(second.draws, draws, 'repeated shadow+blur run is bit-identical');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M798: blur scratch and result arrays do not leak across items or polluted history', () => {
  const { env, pool, pass } = setup();
  const itemA = makeItem('blur(6px)', { bounds: [100, 50, 80, 40], rect: [100, 50, 80, 40] });
  const itemB = makeItem('blur(6px)', { bounds: [160, 100, 40, 20], rect: [160, 100, 40, 20] });
  const runA = runPlan(pass, env, [itemA]);
  const runB = runPlan(pass, env, [itemB]);
  assert.equal(runA.res.ok, true);
  assert.equal(runB.res.ok, true);
  const chainA = runA.draws.filter((d) => d.uniforms.u_offset !== undefined);
  const chainB = runB.draws.filter((d) => d.uniforms.u_offset !== undefined);
  assert.ok(chainA.length >= 4 && chainB.length >= 4);
  assert.notDeepEqual(chainB[0].uniforms.u_texelSize, chainA[0].uniforms.u_texelSize);
  const resB = runB.res;
  resB.items[0].result.region[0] = -999;
  resB.items[0].result.contentRect[0] = -999;
  resB.items[0].result.extent[0] = -999;
  resB.items[0].result.compositeViewport[0] = -999;
  resB.items[0].result.parentViewport[0] = -999;
  resB.items[0].region[0] = -999;
  resB.items[0].bounds[0] = -999;
  resB.items[0].radius[0] = -999;
  resB.items[0].unsupported.push('poison');
  resB.viewport[0] = -999;
  resB.passOrder[0] = 'poison';
  resB.snapshotSources.push('poison');
  for (const d of env.state.drawHistory) {
    for (const v of Object.values(d.uniforms)) {
      if (Array.isArray(v)) v.fill(-12345);
    }
  }
  const runB2 = runPlan(pass, env, [itemB]);
  assert.equal(runB2.res.ok, true);
  assert.deepEqual(runB2.draws, runB.draws, 'mutating results and recorded uniforms must not pollute the next run');
  assert.notEqual(runB2.res.items[0].result.region, resB.items[0].result.region, 'fresh result arrays per run');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M798: custom blur executor still receives full base options and pass accounting', () => {
  const { env, pool, pass } = setup();
  const seen = [];
  const customBlur = (opts) => {
    seen.push(opts);
    return { passCount: 1, drawCalls: 1 };
  };
  const item = makeItem('blur(4px)', { nodeId: 41 });
  const res = pass.composite({ viewport: VIEWPORT, plan: { items: [item] } }, { blur: customBlur });
  assert.equal(res.ok, true);
  assert.equal(seen.length, 1);
  const opts = seen[0];
  assert.equal(opts.blurPx, 4);
  assert.equal(opts.blurCss, 4);
  assert.equal(opts.opacity, 1);
  assert.equal(opts.filterAlpha, 1);
  assert.equal(opts.algorithm, 'kawase');
  assert.equal(opts.levels, 2);
  assert.equal(opts.viewportWidth, 320);
  assert.equal(opts.viewportHeight, 240);
  assert.equal(opts.item, item);
  assert.equal(opts.itemIndex, 0);
  assert.equal(opts.order, 0);
  assert.equal(opts.nodeId, 41);
  assert.equal(opts.earlyRelease, false);
  assert.equal(opts.targetFramebuffer, null);
  assert.ok(Array.isArray(opts.region));
  assert.ok(Array.isArray(opts.radius));
  assert.ok(Array.isArray(opts.uvRect));
  assert.equal(opts.uvRect.length, 4);
  assert.ok(opts.sourceTexture && typeof opts.sourceTexture === 'object');
  assert.ok(opts.logicalWidth > 0 && opts.logicalHeight > 0);
  assert.equal(res.items[0].passCount, 2, 'custom passCount + composite draw');
  assert.equal(res.drawCalls, 2, 'custom drawCalls + composite draw');
  assert.equal(env.state.drawHistory.length, 1, 'only the composite draw hit GL');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
