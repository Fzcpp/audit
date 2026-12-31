import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState, buildFilterMatrix } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const valueCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: valueCoreExports, memory: valueCoreExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const {
  createElementFilterPass,
  ELEMENT_FILTER_SKIP_REASONS,
  ELEMENT_FILTER_ERROR_CODES,
  computeElementFilterRegion,
  isIdentityFilterPlan: isIdentityPlanFromPass,
  isIdentityFilterDescriptor: isIdentityDescFromPass,
} = await import(srcModuleUrl('filter-exec.mjs'));
const {
  isIdentityColorMatrix,
  isIdentityFilterDescriptor,
  isIdentityFilterPlan,
  hasIndependentGroupLayerReason,
} = await import(srcModuleUrl('filters.mjs'));
const { createLayerCompositor, normalizeGroupFilter } = await import(srcModuleUrl('group-layer.mjs'));
const { createCompositePipeline } = await import(srcModuleUrl('composite-pipeline.mjs'));
const indexModule = await import(srcModuleUrl('index.mjs'));

const VIEWPORT = Object.freeze({ width: 320, height: 240, dpr: 1 });

const IDENTITY_CSS = [
  'none',
  'blur(0)',
  'blur(0px)',
  'brightness(1)',
  'opacity(1)',
  'contrast(1)',
  'saturate(1)',
  'sepia(0)',
  'grayscale(0)',
  'hue-rotate(0)',
  'invert(0)',
  'blur(0) brightness(1) contrast(1) saturate(1) sepia(0) grayscale(0) hue-rotate(0) invert(0) opacity(1)',
  'brightness(1) brightness(1) contrast(1) opacity(1)',
];

function setup() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const acquireSizes = [];
  const origAcquire = pool.acquire.bind(pool);
  pool.acquire = (opts) => {
    acquireSizes.push([opts.width, opts.height, Boolean(opts.needDepth)]);
    return origAcquire(opts);
  };
  return { env, pool, acquireSizes };
}

function makeFilterItem(cssOrState, overrides = {}) {
  const state = typeof cssOrState === 'string' || cssOrState === undefined
    ? buildFilterState(cssOrState || 'brightness(1.5)')
    : cssOrState;
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.65,
    color: [1, 1, 1, 0.65],
    blur: state.blurPx || 0,
    extra: [state.blurPx || 0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: state.blurPx || 0,
      blurPx: state.blurPx || 0,
      steps: state.steps,
      alpha: state.alpha,
      filterAlpha: state.filterAlpha,
      needsOffscreenPass: state.needsOffscreenPass,
      supported: state.supported,
      unsupported: state.unsupported,
      state,
    },
    ...overrides,
  };
}

test('m958: identity helpers are exported consistently across module surfaces', () => {
  assert.equal(typeof isIdentityFilterPlan, 'function');
  assert.equal(typeof isIdentityFilterDescriptor, 'function');
  assert.equal(typeof isIdentityColorMatrix, 'function');
  assert.equal(isIdentityPlanFromPass, isIdentityFilterPlan);
  assert.equal(isIdentityDescFromPass, isIdentityFilterDescriptor);
  assert.equal(indexModule.isIdentityFilterPlan, isIdentityFilterPlan);
  assert.equal(indexModule.isIdentityFilterDescriptor, isIdentityFilterDescriptor);
  assert.equal(indexModule.isIdentityColorMatrix, isIdentityColorMatrix);
});

test('m958: buildFilterState identity functions produce exact 0/1 matrices and classify identity', () => {
  const identityNames = [
    ['brightness', 1],
    ['contrast', 1],
    ['saturate', 1],
    ['sepia', 0],
    ['grayscale', 0],
    ['hue-rotate', 0],
    ['invert', 0],
  ];
  for (const [name, value] of identityNames) {
    const state = buildFilterState(`${name}(${value})`);
    assert.equal(state.blurPx, 0, `${name}(${value}) blurPx`);
    assert.equal(state.alpha, 1, `${name}(${value}) alpha`);
    for (const step of state.steps) {
      assert.deepEqual(step.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], `${name}(${value}) exact 3x3 identity matrix`);
      assert.deepEqual(step.offset, [0, 0, 0], `${name}(${value}) zero offset`);
    }
    assert.equal(isIdentityFilterDescriptor(state), true, `descriptor ${name}(${value})`);
    assert.equal(isIdentityFilterDescriptor(buildFilterMatrix(`${name}(${value})`)), true, `buildFilterMatrix ${name}(${value})`);
    assert.equal(isIdentityFilterPlan(makeFilterItem(state)), true, `item ${name}(${value})`);
  }
});

test('m958: isIdentityFilterPlan/Descriptor accept all identity CSS chains and 4x5 matrices, tolerance 0', () => {
  for (const css of IDENTITY_CSS) {
    assert.equal(isIdentityFilterDescriptor(css), true, `descriptor css: ${css}`);
    assert.equal(isIdentityFilterDescriptor(buildFilterState(css)), true, `state css: ${css}`);
    assert.equal(isIdentityFilterPlan(makeFilterItem(css)), true, `item css: ${css}`);
    assert.equal(normalizeGroupFilter(css), null, `normalizeGroupFilter collapses identity: ${css}`);
  }

  const identity4x5 = [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0];
  assert.equal(isIdentityColorMatrix(identity4x5), true);
  assert.equal(isIdentityFilterDescriptor({ matrix: identity4x5, alpha: 1 }), true);
  assert.equal(isIdentityColorMatrix([0.999, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]), false, '0.999 in 4x5 is never identity');

  const nearMisses = [
    'brightness(0.999)',
    'brightness(1.0000001)',
    'contrast(0.999)',
    'saturate(0.999)',
    'invert(0.001)',
    'opacity(0.999)',
    'blur(0.001px)',
    'hue-rotate(360deg)',
    'brightness(1) brightness(0.999)',
    'opacity(1) brightness(0.9999)',
  ];
  for (const css of nearMisses) {
    assert.equal(isIdentityFilterDescriptor(css), false, `near-miss css rejected: ${css}`);
    assert.equal(isIdentityFilterPlan(makeFilterItem(css)), false, `near-miss item rejected: ${css}`);
    assert.notEqual(normalizeGroupFilter(css), null, `near-miss group filter NOT collapsed: ${css}`);
  }

  // Offset 1e-12 is NOT zero under tolerance 0.
  assert.equal(isIdentityFilterDescriptor({
    steps: [{ matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 1e-12] }],
    alpha: 1,
    blurPx: 0,
  }), false, 'tiny non-zero offset fails exact check');
});

test('m958: identity predicate rejects shadows, sigma, alpha!=1, backdrop and offscreen-required flags', () => {
  assert.equal(isIdentityFilterDescriptor({ alpha: 1, blurPx: 0, blurSigma: 2, steps: [] }), false, 'non-zero sigma');
  assert.equal(isIdentityFilterDescriptor({ alpha: 1, blurPx: 0, steps: [], shadows: [{ dx: 0, dy: 0, blur: 0, color: [0, 0, 0, 1] }] }), false, 'shadows list non-empty');
  assert.equal(isIdentityFilterDescriptor(buildFilterState('drop-shadow(0px 0px 0px rgba(0,0,0,0))')), false, 'drop-shadow(0 0 0) still has shadow semantics');
  assert.equal(isIdentityFilterDescriptor({ alpha: 0.999, blurPx: 0, steps: [] }), false, 'alpha 0.999');
  assert.equal(isIdentityFilterDescriptor({ alpha: 1, filterAlpha: 0.5, blurPx: 0, steps: [] }), false, 'filterAlpha 0.5');
  assert.equal(isIdentityFilterDescriptor({ ...buildFilterState('brightness(1)'), needsOffscreenPass: true, functions: [] }), false, 'independent needsOffscreenPass=true flag');

  // Derived needsOffscreenPass from blur(0) functions is allowed; explicit bare flag is not.
  assert.equal(isIdentityFilterPlan(makeFilterItem('blur(0) brightness(1)', { needsOffscreenPass: true })), true, 'item flag derived from state blur(0) functions');
  assert.equal(isIdentityFilterPlan({ role: 'filter', steps: [], blurPx: 0, alpha: 1, needsOffscreenPass: true, bounds: [0, 0, 10, 10] }), false, 'bare item needsOffscreenPass=true without functions');

  // Backdrop items / flags never qualify as element-filter identity pass-through.
  assert.equal(isIdentityFilterPlan({ kind: 8, role: 'backdrop-blur', blur: 0, blurPx: 0, filterAlpha: 1, needsOffscreenPass: false, bounds: [0, 0, 10, 10] }), false);
  assert.equal(isIdentityFilterPlan(makeFilterItem('brightness(1)', { backdropFilter: 'blur(2px)' })), false);
  assert.equal(isIdentityFilterPlan(makeFilterItem('brightness(1)', { role: 'backdrop-blur' })), false);

  // geo / computeElementFilterRegion outputs.
  for (const css of IDENTITY_CSS) {
    const geo = computeElementFilterRegion(makeFilterItem(css), { viewport: [0, 0, 320, 240] });
    assert.equal(geo.identityFilter, true, `geo.identityFilter for ${css}`);
    assert.equal(isIdentityFilterPlan(geo), true, `isIdentityFilterPlan(geo) for ${css}`);
  }
  const nonIdentGeo = computeElementFilterRegion(makeFilterItem('brightness(1.05)'), { viewport: [0, 0, 320, 240] });
  assert.equal(nonIdentGeo.identityFilter, false);
  assert.equal(isIdentityFilterPlan(nonIdentGeo), false);

  assert.equal(isIdentityFilterDescriptor(null), true);
  assert.equal(isIdentityFilterDescriptor('none'), true);
  assert.equal(isIdentityFilterPlan(null), false);
  assert.equal(isIdentityFilterPlan(42), false);
  assert.equal(isIdentityFilterPlan({ steps: [{ matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1] }] }), false, 'NaN step never throws from pure helper');
});

test('m958: hasIndependentGroupLayerReason separates opacity/blend/isolation from filter-only groups', () => {
  assert.equal(hasIndependentGroupLayerReason({ opacity: 1, filter: 'brightness(1)' }), false);
  assert.equal(hasIndependentGroupLayerReason({ opacity: 0.5, filter: 'none' }), true);
  assert.equal(hasIndependentGroupLayerReason({ opacity: 1, filter: 'none', blendMode: 'multiply' }), true);
  assert.equal(hasIndependentGroupLayerReason({ opacity: 1, filter: 'none', blendMode: 'normal' }), false);
  assert.equal(hasIndependentGroupLayerReason({ opacity: 1, filter: 'none', isolated: true }), true);
  assert.equal(hasIndependentGroupLayerReason({ opacity: 1, filter: 'none', isolation: 'isolate' }), true);
});

test('m958: identity filter items emit ZERO FBO snapshot/composite work and draw item once with original alpha', () => {
  for (const css of IDENTITY_CSS) {
    const { env, pool, acquireSizes } = setup();
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
    const item = makeFilterItem(css, { opacity: 0.65 });
    const drawsBefore = env.state.drawHistory.length;
    const res = pass.composite({ viewport: VIEWPORT, plan: { items: [item] } });

    assert.equal(res.ok, true, `ok for ${css}`);
    assert.equal(res.identityCount, 1, `identityCount for ${css}`);
    assert.equal(res.appliedCount, 1);
    assert.equal(res.skippedCount, 0);
    assert.equal(res.items[0].identity, true, `itemResult.identity for ${css}`);
    assert.equal(res.items[0].skipped, false);
    assert.equal(res.items[0].reason, null);

    assert.equal(acquireSizes.length, 0, `ZERO FBO acquire for ${css}`);
    assert.equal(env.state.copyHistory.length, 0, `ZERO copyTexSubImage2D for ${css}`);
    assert.equal(env.state.blitHistory.length, 0, `ZERO blitFramebuffer for ${css}`);
    assert.equal(env.state.clearHistory.length, 0, `ZERO FBO clear for ${css}`);

    assert.equal(env.state.drawHistory.length - drawsBefore, 1, `item drawn ONCE for ${css}`);
    assert.equal(res.drawCalls, 1, `reported drawCalls 1 for ${css}`);
    const draw = env.state.drawHistory[drawsBefore];
    assert.equal(draw.framebuffer, null, 'drawn directly to target framebuffer (no offscreen composite target)');
    assert.equal(draw.uniforms.u_opacity, 0.65, `original item alpha in u_opacity for ${css}`);
    assert.equal(draw.uniforms.u_filterAlpha, undefined, 'identity program has no offscreen filterAlpha multiplier');
    assert.equal(res.items[0].filterAlpha, 1, 'filterAlpha is 1');
    assert.equal(res.items[0].snapshotFlushed, false, 'no snapshot flush');
    assert.equal(res.items[0].result.acquired, 0);
    assert.equal(res.items[0].result.snapshotFlushed, false);
    assert.equal(pool.getStats().inUse, 0, 'no FBO leak');
    assert.deepEqual(env.errors, [], `no mock GL errors for ${css}`);
  }
});

test('m958: identity fast path works with item.opacity=1 and custom drawItem hook', () => {
  const { env, pool, acquireSizes } = setup();
  const seen = [];
  const pass = createElementFilterPass({
    gl: env.gl,
    fboPool: pool,
    drawItem: (info) => {
      seen.push(info);
      return { drawCalls: 1 };
    },
  });
  const res = pass.apply({ items: [makeFilterItem('brightness(1) contrast(1)', { opacity: 1 })] }, { viewport: VIEWPORT });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].identity, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].opacity, 1, 'original alpha passed to drawItem hook');
  assert.equal(seen[0].identity, true);
  assert.equal(acquireSizes.length, 0);
  assert.equal(env.state.copyHistory.length, 0);
  assert.equal(env.state.drawHistory.length, 0, 'hook drew (or simulated draw) with no offscreen GL');
  assert.equal(res.drawCalls, 1);
  assert.deepEqual(env.errors, []);
});

test('m958: non-identity filters still execute full offscreen pass', async (t) => {
  const cases = [
    { label: 'brightness(1.05)', css: 'brightness(1.05)', check: (env) => assert.equal(env.state.drawHistory.at(-1).uniforms.u_filterStepCount, 1) },
    { label: 'blur(0.5px)', css: 'blur(0.5px)', check: (env, res) => assert.ok(res.passCount >= 6, `blur chain ran (${res.passCount})`) },
    { label: 'drop-shadow', css: 'drop-shadow(2px 3px 4px rgba(0,0,0,0.5))', check: (env, res) => {
      assert.equal(res.items[0].shadowsApplied, 1);
      assert.ok(env.state.drawHistory.some((d) => d.uniforms.u_shadowColor !== undefined), 'shadow silhouette draw ran');
    } },
    { label: 'opacity(0.5) filter alpha', css: 'opacity(0.5)', check: (env) => {
      const d = env.state.drawHistory.at(-1);
      assert.equal(d.uniforms.u_filterAlpha, 0.5);
      assert.equal(d.uniforms.u_opacity, 0.65, 'element opacity unchanged and separate');
    } },
    { label: 'chained noop + non-noop', css: 'brightness(1) blur(0) brightness(1.05)', check: (env) => assert.equal(env.state.drawHistory.at(-1).uniforms.u_filterStepCount, 2) },
    { label: 'brightness(0.999)', css: 'brightness(0.999)', check: (env) => assert.equal(env.state.drawHistory.at(-1).uniforms.u_filterStepCount, 1) },
  ];
  for (const c of cases) {
    await t.test(c.label, () => {
      const { env, pool, acquireSizes } = setup();
      const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
      const item = makeFilterItem(c.css, { opacity: 0.65 });
      const res = pass.composite({ viewport: VIEWPORT, plan: { items: [item] } });
      assert.equal(res.ok, true);
      assert.equal(res.identityCount, 0);
      assert.equal(res.appliedCount, 1);
      assert.equal(res.skippedCount, 0);
      assert.equal(res.items[0].identity, false);
      assert.ok(acquireSizes.length >= 1, `${c.label}: FBO snapshot acquired`);
      assert.ok(env.state.copyHistory.length >= 1, `${c.label}: snapshot copy issued`);
      assert.equal(res.items[0].snapshotFlushed, true);
      c.check(env, res);
      assert.equal(pool.getStats().inUse, 0);
      assert.deepEqual(env.errors, []);
    });
  }
});

test('m958: mixed plan paints identity and non-identity items independently without leaks', () => {
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const identItem = makeFilterItem('brightness(1) blur(0)', { nodeId: 1, opacity: 0.5, bounds: [10, 10, 30, 20], rect: [10, 10, 30, 20] });
  const brightItem = makeFilterItem('brightness(1.5)', { nodeId: 2, opacity: 0.8 });
  const res = pass.composite({ viewport: VIEWPORT, plan: { items: [identItem, brightItem] } });
  assert.equal(res.ok, true);
  assert.equal(res.identityCount, 1);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.items[0].identity, true);
  assert.equal(res.items[1].identity, false);
  assert.equal(acquireSizes.length >= 1, true, 'only non-identity item acquired snapshot FBO');
  assert.equal(env.state.copyHistory.length, 1, 'exactly one snapshot copy for the one non-identity item');
  assert.equal(env.state.drawHistory[0].uniforms.u_opacity, 0.5, 'first item direct draw with original opacity');
  assert.equal(env.state.drawHistory.at(-1).uniforms.u_filterStepCount, 1, 'last draw is non-identity colour composite');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m958: url()/unsupported mirror with blur:0 stays fail-closed skipped (never identity pass-through)', () => {
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });

  // Bare plan.filters mirror with blur:0, filterAlpha:1, supported:false, url unsupported.
  const urlMirror = {
    nodeId: 21,
    itemIndex: 0,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    blur: 0,
    blurPx: 0,
    opacity: 0.9,
    filterAlpha: 1,
    alpha: 1,
    supported: false,
    unsupported: ['url'],
    needsOffscreenPass: false,
  };
  assert.equal(isIdentityFilterPlan(urlMirror), false, 'pure helper rejects unsupported mirror even with blur:0');
  assert.equal(isIdentityFilterPlan({ ...urlMirror, supported: false, unsupported: [] }), false);

  const urlStateItem = makeFilterItem('url(#f) blur(0) brightness(1)');
  urlStateItem.blur = 0;
  urlStateItem.extra = [0, 0, 0, 0];
  urlStateItem.filterAlpha = 1;

  const res = pass.composite({
    viewport: VIEWPORT,
    plan: {
      items: [urlStateItem],
      filters: [urlMirror],
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 0, 'url() item never painted');
  assert.equal(res.skippedCount, 1);
  assert.equal(res.identityCount, 0);
  assert.equal(res.items[0].skipped, true);
  assert.equal(res.items[0].identity, false);
  assert.equal(res.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(res.items[0].unsupportedFilter, true);
  assert.equal(env.state.drawHistory.length, 0, 'ZERO draws for fail-closed url items');
  assert.equal(env.state.copyHistory.length, 0);
  assert.equal(acquireSizes.length, 0, 'ZERO FBO acquired for fail-closed url items');

  // Supported bare mirror with needsOffscreenPass:false and blur:0 IS identity
  // at the pass level (the degraded mirror path). As a pure plan it carries no
  // colour/texture draw form, so the helper's item-form guard returns false —
  // the pass gates mirrors by their declared support/alpha/blur fields instead
  // (see the `source === null` bypass in resolveItemFilter).
  const okMirror = {
    nodeId: 22,
    itemIndex: 1,
    bounds: [10, 10, 30, 20],
    rect: [10, 10, 30, 20],
    blur: 0,
    opacity: 0.75,
    filterAlpha: 1,
    alpha: 1,
    supported: true,
    needsOffscreenPass: false,
  };
  assert.equal(isIdentityFilterPlan(okMirror), false, 'colour-less bare mirror is not a provable direct-draw identity as a pure plan');
  const okRes = pass.composite({ viewport: VIEWPORT, plan: { filters: [okMirror] } });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.identityCount, 1);
  assert.equal(okRes.appliedCount, 1);
  assert.equal(okRes.items[0].identity, true);
  assert.equal(env.state.drawHistory.length, 1, 'supported identity mirror drew once');
  assert.equal(env.state.drawHistory[0].uniforms.u_opacity, 0.75, 'original item opacity preserved');
  assert.equal(acquireSizes.length, 0, 'supported identity mirror allocated no FBO');
  env.state.drawHistory.length = 0;

  // Alias `state` nested object that disagrees (non-identity state) is never identity.
  assert.equal(isIdentityFilterPlan({
    role: 'filter',
    bounds: [0, 0, 10, 10],
    filter: { steps: [], alpha: 1, blurPx: 0, state: buildFilterState('brightness(2)') },
  }), false);

  // Mirror-only execution path (plan has only `filters`, no `items`).
  const mirrorOnly = pass.composite({ viewport: VIEWPORT, plan: { filters: [urlMirror] } });
  assert.equal(mirrorOnly.ok, true);
  assert.equal(mirrorOnly.appliedCount, 0);
  assert.equal(mirrorOnly.skippedCount, 1);
  assert.equal(mirrorOnly.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(env.state.drawHistory.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m958: chain>8 and hostile descriptors keep existing fail-closed skip/throw behavior', () => {
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const chain9 = Array.from({ length: 9 }, () => 'brightness(1)').join(' ');
  const state9 = buildFilterState(chain9);
  assert.equal(state9.truncated, true);
  const res9 = pass.composite({ viewport: VIEWPORT, plan: { items: [makeFilterItem(chain9)] } });
  assert.equal(res9.ok, true);
  assert.equal(res9.skippedCount, 1);
  assert.equal(res9.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.FILTER_CHAIN_TOO_LONG);
  assert.equal(env.state.drawHistory.length, 0);
  assert.equal(acquireSizes.length, 0);

  // Hostile non-finite step descriptor still fails closed with INVALID_ITEM (not silently treated as identity).
  const hostile = makeFilterItem({
    steps: [{ name: 'brightness', value: 1, matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0], alpha: 1 }],
    blurPx: 0,
    alpha: 1,
    functions: [],
    needsOffscreenPass: false,
    supported: true,
    unsupported: [],
  });
  assert.equal(isIdentityFilterPlan(hostile), false);
  assert.throws(
    () => pass.composite({ viewport: VIEWPORT, plan: { items: [hostile] } }),
    (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
  );
  assert.equal(env.state.drawHistory.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('m958: pre-draw snapshot with identity-only filter segment acquires no snapshot FBO', () => {
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const itemA = makeFilterItem('brightness(1)', { nodeId: 1, opacity: 0.4, bounds: [10, 10, 40, 20], rect: [10, 10, 40, 20] });
  const itemB = makeFilterItem('blur(0) opacity(1)', { nodeId: 2, opacity: 0.9, bounds: [60, 10, 40, 20], rect: [60, 10, 40, 20] });
  const snap = pass.snapshot({ viewport: VIEWPORT, filterItems: [itemA, itemB] });
  assert.equal(snap.ok, true);
  assert.equal(snap.snapshotFlushed, false, 'no pre-draw FBO snapshot flushed');
  assert.equal(snap.sourceTexture, null);
  assert.equal(acquireSizes.length, 0, 'snapshot() allocated zero FBOs');
  assert.equal(env.state.copyHistory.length, 0);
  snap.release();

  const beforeDraws = env.state.drawHistory.length;
  const present = snap.present({ viewport: VIEWPORT, filterItems: [itemA, itemB] });
  assert.equal(present.ok, true);
  assert.equal(present.identityCount, 2);
  assert.equal(env.state.drawHistory.length - beforeDraws, 2, 'two identity items each drawn once');
  assert.equal(env.state.drawHistory[beforeDraws].uniforms.u_opacity, 0.4);
  assert.equal(env.state.drawHistory[beforeDraws + 1].uniforms.u_opacity, 0.9);
  assert.equal(acquireSizes.length, 0, 'present() still allocated zero FBOs');
  assert.equal(env.state.copyHistory.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m958: group with filter none/identity + opacity 0.5 keeps its opacity group layer', () => {
  for (const filter of ['none', 'brightness(1)', 'blur(0)', 'opacity(1) contrast(1)', undefined]) {
    const { env, pool, acquireSizes } = setup();
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    const handle = comp.beginGroup({ bounds: [20, 30, 100, 50], opacity: 0.5, filter });
    assert.equal(comp.getStackDepth(), 1, 'opacity group stays open on stack');
    assert.equal(handle.filter, null, 'identity filter does not attach a non-identity group filter');
    assert.equal(handle.isolated, false, 'identity filter alone does not force filter isolation');
    assert.equal(acquireSizes.length, 1, 'group layer FBO was allocated');

    const params = comp.endGroup(handle);
    assert.equal(params.opacity, 0.5);
    assert.equal(params.filter, null);
    assert.equal(env.state.drawHistory.length, 1, 'group composited once');
    const draw = env.state.drawHistory[0];
    assert.equal(draw.uniforms.u_opacity, 0.5, 'group opacity uniform preserved');
    assert.equal(draw.uniforms.u_filterAlpha, 1, 'identity filter alpha 1');
    assert.equal(draw.uniforms.u_filterStepCount, 0, 'identity filter step count 0');
    assert.equal(draw.framebuffer, null, 'composited back to parent framebuffer');
    assert.equal(comp.getStats().filteredGroups, 0, 'not counted as a filtered group');
    assert.equal(comp.getStats().acquireCount, 1);
    assert.equal(comp.getStats().releaseCount, 1);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});

test('m958: group filter fast path preserves explicit isolation, blend mode and non-identity filters', () => {
  {
    const { env, pool } = setup();
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    const h = comp.beginGroup({ bounds: [0, 0, 80, 40], opacity: 1, filter: 'brightness(1)', isolated: true });
    assert.equal(h.isolated, true, 'explicit isolation preserved with identity filter');
    assert.equal(h.filter, null);
    comp.endGroup(h);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const { env, pool } = setup();
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    const h = comp.beginGroup({ bounds: [0, 0, 80, 40], opacity: 0.75, filter: 'brightness(1)', blendMode: 'multiply' });
    assert.equal(h.isolated, false, 'group itself not filter-isolated, but blend layer kept');
    comp.endGroup(h);
    // Blend composite issues backdrop snapshot + 1 draw with u_blendId 1 and u_opacity 0.75.
    const last = env.state.drawHistory.at(-1);
    assert.equal(last.uniforms.u_opacity, 0.75);
    assert.equal(last.uniforms.u_blendId, 1);
    assert.equal(last.uniforms.u_filterAlpha, 1);
    assert.ok(env.state.copyHistory.length + env.state.blitHistory.length >= 1, 'blend backdrop snapshot still taken');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const { env, pool } = setup();
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    const h = comp.beginGroup({ bounds: [0, 0, 80, 40], opacity: 0.9, filter: 'brightness(1.05)' });
    assert.equal(h.isolated, true, 'non-identity filter group still filter-isolated');
    assert.ok(h.filter !== null);
    comp.endGroup(h);
    const last = env.state.drawHistory.at(-1);
    assert.equal(last.uniforms.u_filterStepCount, 1);
    assert.equal(last.uniforms.u_filterAlpha, 1);
    assert.equal(comp.getStats().filteredGroups, 1);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    const { env, pool } = setup();
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    assert.throws(
      () => comp.beginGroup({ bounds: [0, 0, 80, 40], opacity: 0.5, filter: 'url(#f) brightness(1)' }),
      /unsupported filter/,
    );
    assert.equal(comp.getStackDepth(), 0);
    assert.equal(pool.getStats().inUse, 0, 'unsupported group filter throws before any FBO acquire');
    assert.deepEqual(env.errors, []);
  }
});

test('m958-r2 (P1): string-form url() filter stays fail-closed skipped end-to-end (never identity pass-through)', () => {
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });

  // The exact reviewer probe: CSS-string `filter` form (no filterState seat).
  for (const cssFilter of ['url(#f) blur(0) brightness(1)', 'url(#f)', 'frobnicate(2) blur(0)']) {
    const item = {
      kind: RENDER_KIND.LAYER_QUAD,
      role: 'filter',
      filter: cssFilter,
      opacity: 1,
      bounds: [100, 50, 80, 40],
      rect: [100, 50, 80, 40],
      radius: [0, 0, 0, 0],
      matrix: [1, 0, 0, 1, 0, 0],
      color: [1, 1, 1, 1],
    };
    assert.equal(isIdentityFilterPlan(item), false, `helper rejects string filter: ${cssFilter}`);
    assert.equal(isIdentityFilterDescriptor(cssFilter), false, `descriptor rejects: ${cssFilter}`);
    const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
    assert.equal(geo.identityFilter, false, `geo.identityFilter false for ${cssFilter}`);
    assert.equal(geo.blocked, true, `geo.blocked true for ${cssFilter}`);
    assert.equal(geo.skipped, true, `geo.skipped for ${cssFilter}`);
    assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER, `geo.reason for ${cssFilter}`);
    assert.equal(geo.supported, false, `geo.supported false for ${cssFilter}`);
    assert.ok(geo.unsupported.length > 0, `geo.unsupported seeded for ${cssFilter}`);
  }

  const item = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    filter: 'url(#f) blur(0) brightness(1)',
    opacity: 1,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 1],
  };
  const res = pass.composite({ viewport: VIEWPORT, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.identityCount, 0, 'string url() never counted as identity');
  assert.equal(res.appliedCount, 0, 'string url() never painted');
  assert.equal(res.skippedCount, 1);
  assert.equal(res.items[0].identity, false);
  assert.equal(res.items[0].skipped, true);
  assert.equal(res.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(res.items[0].unsupportedFilter, true);
  assert.equal(env.state.drawHistory.length, 0, 'ZERO draws for string url() item');
  assert.equal(env.state.copyHistory.length, 0, 'ZERO snapshot copies');
  assert.equal(env.state.blitHistory.length, 0, 'ZERO blits');
  assert.equal(acquireSizes.length, 0, 'ZERO FBO acquires');

  // The pre-draw snapshot gate also rejects it: a real snapshot is taken and
  // present() still skips the item (never identityFastPath).
  const snap = pass.snapshot({ viewport: VIEWPORT, filterItems: [item] });
  assert.equal(snap.ok, true);
  assert.equal(snap.identityFastPath, undefined, 'snapshot() is not the identity fast path for url() string items');
  assert.notEqual(snap.identityFastPath, true);
  assert.equal(snap.snapshotFlushed, true, 'snapshot gate took the real pre-draw snapshot');
  const present = snap.present({ viewport: VIEWPORT, filterItems: [item] });
  assert.equal(present.ok, true);
  assert.equal(present.appliedCount, 0);
  assert.equal(present.skippedCount, 1);
  assert.equal(present.items[0].reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  assert.equal(env.state.drawHistory.length, 0, 'present() drew nothing for the url() string item');
  assert.equal(pool.getStats().inUse, 0, 'snapshot FBO released after present');

  // A supported string-form identity filter still takes the fast path.
  const okItem = { ...item, filter: 'brightness(1) blur(0)' };
  assert.equal(isIdentityFilterPlan(okItem), true, 'supported string identity still qualifies');
  const okRes = pass.composite({ viewport: VIEWPORT, plan: { items: [okItem] } });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.identityCount, 1);
  assert.equal(okRes.items[0].identity, true);
  assert.equal(env.state.drawHistory.length, 1, 'supported identity string item drew once');
  assert.equal(acquireSizes.length, 1, 'only the snapshot() above allocated an FBO (identity composite allocated none)');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m958-r2 (P1): every declared filter seat must agree — structured seats cannot rescue a url() string', () => {
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const identityState = buildFilterState('brightness(1)');

  // Structured identity state beside a url() string: the string is a declared
  // filter too, so the item is blocked and skipped — never identity.
  const contradictory = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 31,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    color: [1, 1, 1, 1],
    filterState: identityState,
    filter: 'url(#f) brightness(1)',
  };
  assert.equal(isIdentityFilterPlan(contradictory), false, 'helper: url() string beside identity state stays false');
  const geo = computeElementFilterRegion(contradictory, { viewport: [0, 0, 320, 240] });
  assert.equal(geo.identityFilter, false);
  assert.equal(geo.blocked, true);
  assert.equal(geo.skipped, true);
  assert.equal(geo.reason, ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER);
  const res = pass.composite({ viewport: VIEWPORT, plan: { items: [contradictory] } });
  assert.equal(res.ok, true);
  assert.equal(res.identityCount, 0);
  assert.equal(res.appliedCount, 0);
  assert.equal(res.skippedCount, 1);
  assert.equal(env.state.drawHistory.length, 0, 'contradictory item never painted as identity');
  assert.equal(acquireSizes.length, 0);

  // Reverse: url() in the structured state beside an identity string.
  const reverse = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 32,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    color: [1, 1, 1, 1],
    filterState: buildFilterState('url(#f) brightness(1)'),
    filter: 'brightness(1)',
  };
  assert.equal(isIdentityFilterPlan(reverse), false, 'helper: url() state beside identity string stays false');
  const res2 = pass.composite({ viewport: VIEWPORT, plan: { items: [reverse] } });
  assert.equal(res2.identityCount, 0);
  assert.equal(res2.appliedCount, 0);
  assert.equal(res2.skippedCount, 1);
  assert.equal(env.state.drawHistory.length, 0);

  // Identity string beside a NON-identity structured state: also not identity.
  const disagree = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 33,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    color: [1, 1, 1, 1],
    filterState: buildFilterState('brightness(1.5)'),
    filter: 'brightness(1)',
  };
  assert.equal(isIdentityFilterPlan(disagree), false, 'helper: non-identity state beside identity string stays false');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m958-r2 (P2): identity fast path disqualifies texture/uv/matrix/radius/clip/colour diversity (snapshot fallback)', () => {
  // Production form qualifies (render-plan emits textureRef:null, default uv,
  // translation matrix, zero radius, no clip, 4-channel colour).
  const prod = makeFilterItem('brightness(1)', { textureRef: null, uvRect: [0, 0, 1, 1] });
  assert.equal(isIdentityFilterPlan(prod), true, 'production item form qualifies');

  const disqualifiers = [
    ['textureRef non-null', { textureRef: 99 }],
    ['texture handle', { texture: { id: 1 } }],
    ['subrect uvRect', { uvRect: [0.25, 0.25, 0.75, 0.75] }],
    ['non-translation matrix (rotation)', { matrix: [0, 1, -1, 0, 210, 5] }],
    ['non-translation matrix (scale)', { matrix: [2, 0, 0, 2, 0, 0] }],
    ['non-zero radius', { radius: [4, 0, 0, 0] }],
    ['clipRect present', { clipRect: [90, 40, 200, 200] }],
    ['scalar clip alias', { clip: [90, 40, 200, 200] }],
  ];
  for (const [label, patch] of disqualifiers) {
    const item = makeFilterItem('brightness(1)', patch);
    assert.equal(isIdentityFilterPlan(item), false, `helper disqualifies: ${label}`);
    const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
    assert.equal(geo.identityFilter, false, `geo.identityFilter false for ${label}`);
    assert.equal(geo.skipped, false, `geo not skipped for ${label} (falls back to snapshot path)`);
  }

  // Colour-less / malformed-colour items also fall back (direct quad has no
  // real pixels to paint).
  const noColor = makeFilterItem('brightness(1)');
  delete noColor.color;
  assert.equal(isIdentityFilterPlan(noColor), false, 'colour-less item disqualified');
  assert.equal(isIdentityFilterPlan(makeFilterItem('brightness(1)', { color: [1, 1, 1] })), false, '3-channel colour disqualified');
  assert.equal(isIdentityFilterPlan(makeFilterItem('brightness(1)', { color: [1, 1, NaN, 1] })), false, 'non-finite colour disqualified');

  // Translation-only matrices and default uv still qualify.
  assert.equal(isIdentityFilterPlan(makeFilterItem('brightness(1)', { matrix: [1, 0, 0, 1, 10, 20] })), true, 'translation matrix qualifies');
  assert.equal(isIdentityFilterPlan(makeFilterItem('brightness(1)', { uvRect: [0, 0, 1, 1] })), true, 'default uv qualifies');

  // End-to-end: a texture-bearing identity-filter item runs the full snapshot
  // path (FBO acquired, snapshot copied, offscreen composite) instead of the
  // flat-colour direct draw.
  const { env, pool, acquireSizes } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const textured = makeFilterItem('brightness(1)', { textureRef: 99, uvRect: [0.25, 0.25, 0.75, 0.75], color: [1, 0, 0, 1] });
  const res = pass.composite({ viewport: VIEWPORT, plan: { items: [textured] } });
  assert.equal(res.ok, true);
  assert.equal(res.identityCount, 0, 'textured item never identity direct-drawn');
  assert.equal(res.items[0].identity, false);
  assert.equal(res.appliedCount, 1, 'textured item still painted via snapshot path');
  assert.ok(acquireSizes.length >= 1, 'snapshot FBO acquired for textured item');
  assert.ok(env.state.copyHistory.length >= 1, 'snapshot copy issued for textured item');
  assert.equal(res.items[0].snapshotFlushed, true);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m958-r2 (P2): field-less objects carry no identity evidence (empty-object vacuity closed)', () => {
  assert.equal(isIdentityFilterDescriptor(undefined), true, 'undefined = no filter declared');
  assert.equal(isIdentityFilterDescriptor(null), true, 'null = no filter declared');
  assert.equal(isIdentityFilterDescriptor('none'), true, "'none' = no filter declared");
  assert.equal(isIdentityFilterDescriptor(''), true, "'' = no filter declared");
  assert.equal(isIdentityFilterDescriptor({}), false, 'field-less object has no evidence');
  assert.equal(isIdentityFilterPlan({}), false, 'empty plan input has no evidence');
  assert.equal(isIdentityFilterPlan({ bounds: [0, 0, 10, 10] }), false, 'bounds-only input has no evidence');
  assert.equal(isIdentityFilterPlan({ identityFilter: true, bounds: [0, 0, 10, 10] }), false, 'identityFilter claim alone is not evidence');
  assert.equal(isIdentityFilterDescriptor({ bounds: [0, 0, 10, 10] }), false, 'bounds-only descriptor has no evidence');

  // Positive evidence still qualifies.
  assert.equal(isIdentityFilterDescriptor({ supported: true, steps: [], alpha: 1, blurPx: 0 }), true, 'explicit supported mirror declaration is evidence');
  assert.equal(isIdentityFilterDescriptor(buildFilterState('none')), true, 'buildFilterState none carries evidence');
  assert.equal(isIdentityFilterDescriptor(buildFilterState('brightness(1)')), true);
  assert.equal(isIdentityFilterPlan({ filter: 'brightness(1)' }), true, 'string filter field is evidence');

  // Resolved geo from the production path still evaluates identity.
  const geo = computeElementFilterRegion(makeFilterItem('brightness(1)'), { viewport: [0, 0, 320, 240] });
  assert.equal(geo.identityFilter, true);
  assert.equal(isIdentityFilterPlan(geo), true, 'resolved geo exempt from item-form guard');
});

test('m958: composite pipeline runs identity fast path and avoids offscreen snapshot churn', () => {
  {
    const { env, pool, acquireSizes } = setup();
    const pipeline = createCompositePipeline({ gl: env.gl, fboPool: pool });
    const item = makeFilterItem('brightness(1) contrast(1)', { opacity: 0.55 });
    const res = pipeline.composite({ viewport: VIEWPORT, plan: { items: [item] }, timestamp: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.noop, false);
    assert.equal(res.filterResult.identityCount, 1);
    assert.equal(res.filterResult.items[0].identity, true);
    assert.equal(acquireSizes.length, 0, 'pipeline identity filter acquired zero FBOs');
    assert.equal(env.state.copyHistory.length, 0);
    assert.equal(env.state.drawHistory.length, 1);
    assert.equal(env.state.drawHistory[0].uniforms.u_opacity, 0.55);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
    pipeline.dispose();
  }
  {
    const { env, pool, acquireSizes } = setup();
    const pipeline = createCompositePipeline({ gl: env.gl, fboPool: pool });
    const item = makeFilterItem('blur(0) brightness(1)', { opacity: 0.7 });
    const snap = pipeline.snapshot({ viewport: VIEWPORT, filterItems: [item], segmentIndex: 0 });
    assert.ok(snap && snap.ok === true);
    assert.equal(snap.snapshotFlushed, false, 'pipeline identity-only filter snapshot did not flush an FBO');
    assert.equal(acquireSizes.length, 0, 'pipeline snapshot acquired zero FBOs for identity-only filter segment');
    assert.equal(env.state.copyHistory.length, 0);

    const res = snap.present({ viewport: VIEWPORT, filterItems: [item] });
    assert.equal(res.ok, true);
    assert.equal(env.state.drawHistory.length, 1, 'identity item drawn once on present');
    assert.equal(env.state.drawHistory[0].uniforms.u_opacity, 0.7);
    assert.equal(acquireSizes.length, 0, 'present still acquired zero FBOs');
    assert.equal(env.state.copyHistory.length, 0);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
    pipeline.dispose();
  }
});
