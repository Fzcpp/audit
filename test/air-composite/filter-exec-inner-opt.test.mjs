// M941 / ADR-038 F5: filter-exec behaviour contract tests. Exercises
// createElementFilterPass directly against a recording mock GL and asserts
// concrete pass/draw counts, region rects, draw uniforms, pass order,
// multi-item scratch isolation, repeated-call determinism and fail-closed
// typed error contracts without loading any git baseline module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { createMockGL, srcDirPath, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WORKTREE_ROOT = path.resolve(srcDirPath(), '..', '..');

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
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
  ELEMENT_FILTER_ERROR_CODES,
  ELEMENT_FILTER_PASS_ORDER,
  createElementFilterPass,
} = await import(srcModuleUrl('filter-exec.mjs'));

const VIEWPORT = { width: 320, height: 240, dpr: 1 };

function makeItem(filter, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter,
    opacity: 0.9,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 0.9],
    ...overrides,
  };
}

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

function makeCallCanonicalizer() {
  let ordinal = 0;
  const seen = new WeakMap();
  const tokenFor = (value) => {
    if (value === null || value === undefined || typeof value !== 'object') {
      if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
      if (typeof value === 'number' && Object.is(value, -0)) return '-0';
      if (typeof value === 'bigint') return `${value}n`;
      return value;
    }
    if (ArrayBuffer.isView(value)) return { view: value.constructor.name, values: Array.from(value) };
    if (Array.isArray(value)) return value.map(tokenFor);
    let id = seen.get(value);
    if (id === undefined) {
      ordinal += 1;
      id = `${value.__mockKind || 'object'}#${ordinal}`;
      seen.set(value, id);
    }
    return id;
  };
  return (calls) => calls.map((call) => [call.method, call.args.map(tokenFor)]);
}

function copyDraws(env, from = 0) {
  return env.state.drawHistory.slice(from).map((draw) => {
    const uniforms = {};
    for (const [key, value] of Object.entries(draw.uniforms)) {
      uniforms[key] = Array.isArray(value) ? value.slice() : ArrayBuffer.isView(value) ? Array.from(value) : value;
    }
    return {
      mode: draw.mode,
      first: draw.first,
      count: draw.count,
      viewport: draw.viewport.slice(),
      uniforms,
      blendEnabled: draw.blendEnabled,
      blendFunc: draw.blendFunc.slice(),
      blendEquation: draw.blendEquation.slice(),
      scissorTest: draw.scissorTest,
      stencilTest: draw.stencilTest,
      depthTest: draw.depthTest,
      cullFaceEnabled: draw.cullFaceEnabled,
    };
  });
}

function runWithResult(items, callExtra = {}) {
  const { env, pool } = makeEnv();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const result = pass.composite({ viewport: VIEWPORT, plan: { items }, levels: 2, ...callExtra });
  return {
    result,
    calls: makeCallCanonicalizer()(env.calls),
    draws: copyDraws(env),
    errors: env.errors.slice(),
    inUse: pool.getStats().inUse,
    pass,
    env,
  };
}

function normalizeForCompare(value) {
  return JSON.parse(JSON.stringify(value, (_k, v) => {
    if (typeof v === 'number' && Number.isNaN(v)) return '__NaN__';
    if (typeof v === 'number' && Object.is(v, -0)) return 0;
    if (typeof v === 'bigint') return String(v);
    return v;
  }));
}

const SCENARIOS = [
  ['blur(6px)', 'blur kawase', { passCount: 6, blurPx: 6, region: [89, 39, 102, 62], stepCount: 0, shadows: 0, acquired: 6, peak: 6 }],
  ['blur(4px) brightness(1.3)', 'blur + brightness', { passCount: 6, blurPx: 4, region: [92, 42, 96, 56], stepCount: 1, shadows: 0, acquired: 6, peak: 6 }],
  ['brightness(0.5)', 'brightness', { passCount: 1, blurPx: 0, region: [100, 50, 80, 40], stepCount: 1, shadows: 0, acquired: 1, peak: 1 }],
  ['contrast(1.4)', 'contrast', { passCount: 1, blurPx: 0, region: [100, 50, 80, 40], stepCount: 1, shadows: 0, acquired: 1, peak: 1 }],
  ['drop-shadow(5px 3px 2px rgba(0, 0, 0, 0.5))', 'drop-shadow', { passCount: 7, blurPx: 0, region: [100, 48, 90, 50], stepCount: 0, shadows: 1, acquired: 6, peak: 6 }],
  [
    'drop-shadow(4px 2px 3px rgba(0, 0, 0, 0.4)) blur(4px) brightness(1.3) contrast(1.2)',
    'combined drop-shadow + blur + colour chain',
    { passCount: 12, blurPx: 4, region: [92, 42, 99, 57], stepCount: 2, shadows: 1, acquired: 11, peak: 10 },
  ],
];

test('M941 exported pass-order constant is the pinned 4-stage order', () => {
  assert.deepEqual(ELEMENT_FILTER_PASS_ORDER, [
    'snapshot-element-region',
    'drop-shadow-composite',
    'blur-chain',
    'filter-color-composite',
  ]);
});

for (const [css, label, expected] of SCENARIOS) {
  test(`M941: ${label} (${css}) produces exact pass/draw counts, region, step count and releases FBO handles`, () => {
    const next = runWithResult([makeItem(css)]);
    assert.deepEqual(next.errors, [], 'no mock GL errors');
    assert.equal(next.inUse, 0, 'pool handles released');
    assert.equal(next.draws.length, expected.passCount, `${label}: GL draw call count`);
    assert.ok(next.calls.length > 0, `${label}: GL calls recorded`);

    const r = normalizeForCompare(next.result);
    assert.equal(r.ok, true);
    assert.equal(r.itemCount, 1);
    assert.equal(r.count, 1);
    assert.equal(r.appliedCount, 1);
    assert.equal(r.identityCount, 0);
    assert.equal(r.skippedCount, 0);
    assert.equal(r.passCount, expected.passCount);
    assert.equal(r.drawCalls, expected.passCount);
    assert.equal(r.algorithm, 'kawase');
    assert.deepEqual(r.passOrder, ELEMENT_FILTER_PASS_ORDER);
    assert.equal(r.liveCanvas, true);
    assert.equal(r.liveCanvasItems, 1);
    assert.equal(r.flushedSnapshots, 1);
    assert.deepEqual(r.snapshotSources, ['live-canvas']);
    assert.deepEqual(r.viewport, [0, 0, 320, 240]);
    assert.deepEqual(r.errors, []);

    const it = r.results[0];
    assert.equal(it.order, 0);
    assert.equal(it.itemIndex, 0);
    assert.equal(it.nodeId, 7);
    assert.equal(it.skipped, false);
    assert.equal(it.reason, null);
    assert.equal(it.blurPx, expected.blurPx);
    assert.equal(it.blurCss, expected.blurPx);
    assert.equal(it.opacity, 0.9);
    assert.equal(it.filterAlpha, 1);
    assert.equal(it.passCount, expected.passCount);
    assert.equal(it.drawCalls, expected.passCount);
    assert.equal(it.shadowsApplied, expected.shadows);
    assert.equal(it.identity, false);
    assert.equal(it.supported, true);
    assert.deepEqual(it.bounds, [100, 50, 80, 40]);
    assert.deepEqual(it.region, expected.region);
    assert.deepEqual(it.result.region, expected.region);
    assert.deepEqual(it.result.contentRect, [100, 50, 80, 40]);
    assert.deepEqual(it.result.extent, expected.region);
    assert.equal(it.result.passCount, expected.passCount);
    assert.equal(it.result.drawCalls, expected.passCount);
    assert.equal(it.result.blurPx, expected.blurPx);
    assert.equal(it.result.acquired, expected.acquired);
    assert.equal(it.result.peakInUse, expected.peak);
    assert.equal(it.result.snapshotSource, 'live-canvas');

    const lastDraw = next.draws[next.draws.length - 1];
    assert.equal(lastDraw.mode, next.env.gl.TRIANGLE_STRIP);
    assert.equal(lastDraw.first, 0);
    assert.equal(lastDraw.count, 4);
    assert.equal(lastDraw.uniforms.u_opacity, 0.9);
    assert.equal(lastDraw.uniforms.u_filterAlpha, 1);
    assert.equal(lastDraw.uniforms.u_filterStepCount, expected.stepCount);
    next.pass.dispose();
    assert.equal(next.pass.disposed, true);
  });
}

test('M941 colour filter matrices match CSS definitions (brightness scales diagonal; contrast uses slope and 0.5-0.5*slope offset)', () => {
  const bright = runWithResult([makeItem('brightness(0.5)')]);
  const cBright = bright.draws[bright.draws.length - 1];
  assert.deepEqual(Array.from(cBright.uniforms.u_filterMatrixData).slice(0, 9), [0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5]);
  assert.deepEqual(Array.from(cBright.uniforms.u_filterOffsetData).slice(0, 3), [0, 0, 0]);

  const contrast = runWithResult([makeItem('contrast(1.4)')]);
  const cContrast = contrast.draws[contrast.draws.length - 1];
  const mat = Array.from(cContrast.uniforms.u_filterMatrixData).slice(0, 9);
  assert.ok(Math.abs(mat[0] - 1.4) < 1e-6 && Math.abs(mat[4] - 1.4) < 1e-6 && Math.abs(mat[8] - 1.4) < 1e-6, 'contrast diagonal is 1.4');
  const off = Array.from(cContrast.uniforms.u_filterOffsetData).slice(0, 3);
  const expectedOffset = 0.5 - 0.5 * 1.4;
  for (const v of off) assert.ok(Math.abs(v - expectedOffset) < 1e-6, `contrast offset ${v} close to ${expectedOffset}`);
});

test('M941 blur+brightness stage order is fixed: brightness then blur matches blur then brightness, and chain >8 steps skips fail-closed', () => {
  const a = runWithResult([makeItem('blur(4px) brightness(1.3)')]);
  const b = runWithResult([makeItem('brightness(1.3) blur(4px)')]);
  assert.deepEqual(normalizeForCompare(a.result), normalizeForCompare(b.result), 'blur before colour stage regardless of CSS chain position');
  assert.deepEqual(a.calls, b.calls, 'identical GL call sequence for both CSS orderings');

  const longChain = Array.from({ length: 9 }, () => 'brightness(1.1)').join(' ');
  const tooLong = runWithResult([makeItem(longChain)]);
  assert.deepEqual(tooLong.errors, []);
  assert.equal(tooLong.inUse, 0);
  assert.equal(tooLong.draws.length, 0, 'truncated chain must never draw');
  assert.equal(tooLong.result.skippedCount, 1);
  assert.equal(tooLong.result.appliedCount, 0);
  assert.equal(tooLong.result.results[0].reason, 'filter-chain-too-long');
  assert.equal(tooLong.result.results[0].result, null);

  const unsupported = runWithResult([makeItem('url(#filter)')]);
  assert.equal(unsupported.result.skippedCount, 1);
  assert.equal(unsupported.result.results[0].reason, 'unsupported-filter');
  assert.equal(unsupported.result.results[0].unsupportedFilter, true);
  assert.deepEqual(unsupported.draws, []);
  assert.equal(unsupported.inUse, 0);
});

test('M941 multi-item mixed plan keeps per-item bounds, identity and step counts isolated (no shared scratch leakage)', () => {
  const items = [
    makeItem('drop-shadow(4px 2px 3px rgba(0, 0, 0, 0.4)) blur(4px) brightness(1.3)', { nodeId: 101, bounds: [20, 30, 60, 40], rect: [20, 30, 60, 40] }),
    makeItem('brightness(1)', { nodeId: 102, bounds: [120, 30, 50, 30], rect: [120, 30, 50, 30] }),
    makeItem('contrast(0.8) saturate(1.5)', { nodeId: 103, bounds: [40, 110, 70, 50], rect: [40, 110, 70, 50] }),
    makeItem('blur(5px)', { nodeId: 104, bounds: [160, 120, 45, 35], rect: [160, 120, 45, 35] }),
  ];
  const next = runWithResult(items);
  assert.deepEqual(next.errors, []);
  assert.equal(next.inUse, 0);
  assert.equal(next.draws.length, 20);
  assert.equal(next.result.itemCount, 4);
  assert.equal(next.result.appliedCount, 4);
  assert.equal(next.result.identityCount, 1);
  assert.equal(next.result.skippedCount, 0);
  assert.equal(next.result.passCount, 20);
  assert.equal(next.result.drawCalls, 20);
  assert.deepEqual(next.result.snapshotSources, ['live-canvas', 'live-canvas', 'live-canvas']);

  const expectedPerItem = [
    { nodeId: 101, region: [12, 22, 79, 57], passCount: 12, identity: false, blurPx: 4, stepCount: 1, shadows: 1 },
    { nodeId: 102, region: [120, 30, 50, 30], passCount: 1, identity: true, blurPx: 0, stepCount: 0, shadows: 0 },
    { nodeId: 103, region: [40, 110, 70, 50], passCount: 1, identity: false, blurPx: 0, stepCount: 2, shadows: 0 },
    { nodeId: 104, region: [150, 110, 65, 55], passCount: 6, identity: false, blurPx: 5, stepCount: 0, shadows: 0 },
  ];
  next.result.results.forEach((it, i) => {
    const exp = expectedPerItem[i];
    assert.equal(it.nodeId, exp.nodeId);
    assert.equal(it.order, i);
    assert.deepEqual(it.region, exp.region, `item ${i} region`);
    assert.equal(it.passCount, exp.passCount);
    assert.equal(it.identity, exp.identity);
    assert.equal(it.blurPx, exp.blurPx);
    assert.equal(it.shadowsApplied, exp.shadows);
  });

  assert.equal(next.draws[11].uniforms.u_filterStepCount, 1, 'item 0 composite uses only its own 1 colour step');
  assert.equal(next.draws[12].uniforms.u_opacity, 0.9, 'item 1 identity draw uses original item opacity directly');
  assert.equal(next.draws[13].uniforms.u_filterStepCount, 2, 'item 2 composite uses its own 2 colour steps');
  assert.equal(next.draws[19].uniforms.u_filterStepCount, 0, 'item 3 blur-only composite uses 0 colour steps');
  next.pass.dispose();
});

test('M941 same pass reuse across repeated composite calls is deterministic and releases pool handles every run', () => {
  const items = [makeItem('drop-shadow(2px 2px 2px rgba(0, 0, 0, 0.5)) blur(3px)')];
  const { env, pool } = makeEnv();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const first = pass.composite({ viewport: VIEWPORT, plan: { items }, levels: 2 });
  const firstDrawCalls = env.calls.filter((c) => c.method === 'drawArrays' || c.method === 'drawElements').map((c) => [c.method, c.args.slice()]);
  const firstDraws = copyDraws(env);
  const from = env.state.drawHistory.length;
  const second = pass.composite({ viewport: VIEWPORT, plan: { items }, levels: 2 });
  const secondDraws = copyDraws(env, from);
  const secondDrawCalls = env.calls.filter((c) => c.method === 'drawArrays' || c.method === 'drawElements').slice(firstDrawCalls.length).map((c) => [c.method, c.args.slice()]);

  assert.ok(firstDrawCalls.length > 0, 'draw calls were issued');
  assert.deepEqual(normalizeForCompare(second), normalizeForCompare(first));
  assert.deepEqual(secondDraws, firstDraws);
  assert.deepEqual(secondDrawCalls, firstDrawCalls);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pass.getStats().runs, 2);
  assert.equal(pass.getStats().applied, 2);
  assert.equal(pass.getStats().failures, 0);
  pass.dispose();
});

test('mutation negative: invalid bounds / invalid algorithm / zero-size bounds / disposed pass / FBO acquire failure never draw or leak handles', () => {
  const { env, pool } = makeEnv();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });

  assert.throws(
    () => pass.composite({ viewport: VIEWPORT, plan: { items: [makeItem('blur(3px)', { bounds: [NaN, 50, 80, 40], rect: [NaN, 50, 80, 40] })] }, levels: 2 }),
    (err) => err.name === 'ElementFilterPassError' && err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS,
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.drawHistory.length, 0);
  assert.equal(pass.getStats().failures, 1);

  assert.throws(
    () => pass.composite({ viewport: VIEWPORT, plan: { items: [makeItem('blur(3px)')] }, levels: 2, algorithm: 'bogus' }),
    (err) => err.name === 'ElementFilterPassError' && err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ALGORITHM,
  );
  assert.equal(env.state.drawHistory.length, 0);
  assert.equal(pool.getStats().inUse, 0);

  const emptyBounds = pass.composite({
    viewport: VIEWPORT,
    plan: { items: [makeItem('blur(3px)', { bounds: [10, 10, 0, 40], rect: [10, 10, 0, 40] })] },
    levels: 2,
  });
  assert.equal(emptyBounds.skippedCount, 1);
  assert.equal(emptyBounds.results[0].reason, 'empty-bounds');
  assert.equal(env.state.drawHistory.length, 0);

  const boom = new Error('fbo alloc failed');
  const badPool = { acquire() { throw boom; }, release() {}, disposed: false };
  const poolFailPass = createElementFilterPass({ gl: env.gl, fboPool: badPool });
  assert.throws(
    () => poolFailPass.composite({ viewport: VIEWPORT, plan: { items: [makeItem('blur(3px)')] }, levels: 2 }),
    (err) => err.name === 'ElementFilterPassError' && err.code === ELEMENT_FILTER_ERROR_CODES.PASS_FAILED && err.cause === boom,
  );
  poolFailPass.dispose();

  pass.dispose();
  assert.throws(
    () => pass.composite({ viewport: VIEWPORT, plan: { items: [makeItem('blur(3px)')] }, levels: 2 }),
    (err) => err.name === 'ElementFilterPassError' && err.code === ELEMENT_FILTER_ERROR_CODES.DISPOSED,
  );
  assert.equal(env.state.drawHistory.length, 0, 'no draws emitted after failures or dispose');
});
