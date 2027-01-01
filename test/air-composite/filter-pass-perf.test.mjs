// M567 FILTERSPERF: CSS filter chain pass packing and per-item state setup.
// Pure Node mock GL + real kernel value-core adapter, no browser.
//
// Pinned baseline vs optimized behaviour:
//  - Colour-matrix functions (brightness/contrast/saturate/...) already pack
//    into ONE group-layer composite pass (u_filterStepCount steps in a single
//    fragment loop), so N adjacent colour functions cost 1 FBO snapshot +
//    1 composite draw, never N offscreen passes.
//  - A CSS string `filter` seat is parsed by the kernel ONCE per item; the
//    parsed state is reused for classification, step normalisation and the
//    group-filter upload (baseline re-parsed the same string 3 times).
//  - The 3x3 matrix uniform upload reuses one scratch Float32Array per pass
//    instead of allocating a fresh typed array on every draw.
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

const wasmInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const realExports = wasmInstance.exports;

function makeCountingAdapter() {
  let parseCalls = 0;
  const wrapped = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const value = realExports[key];
    if (typeof value !== 'function') {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = (...args) => {
      if (key === 'air_style_value_parse_filter') parseCalls += 1;
      return value.apply(realExports, args);
    };
  }
  const adapter = createValueCoreAdapter({ exports: wrapped, memory: realExports.memory });
  return { adapter, getParseCalls: () => parseCalls, resetParseCalls: () => { parseCalls = 0; } };
}

const counting = makeCountingAdapter();
const priorProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => counting.adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

const { createElementFilterPass } = await import(srcModuleUrl('filter-exec.mjs'));

function stringFilterItem(css, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter: css,
    opacity: 1,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 1],
    ...overrides,
  };
}

function setupPass() {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createFboPool({ gl: env.gl });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  return { env, pool, pass };
}

function filterDraws(env) {
  return env.state.drawHistory.filter((d) => d.uniforms && d.uniforms.u_filterStepCount !== undefined);
}

test('M567: adjacent colour-matrix filters pack into ONE offscreen composite pass', () => {
  const { env, pool, pass } = setupPass();
  const item = stringFilterItem('brightness(1.1) contrast(1.2) saturate(0.8)');
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  // One snapshot FBO acquired; no per-function intermediate FBO/pass.
  assert.equal(res.items[0].result.acquired, 1, 'single snapshot FBO for the whole colour chain');
  assert.equal(res.items[0].result.peakInUse, 1, 'no extra intermediate handles');
  assert.equal(res.passCount, 1, 'single composite draw carries every colour step');
  const draws = filterDraws(env);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].uniforms.u_filterStepCount, 3, 'all three colour functions packed as 3 shader steps');
  assert.equal(draws[0].uniforms.u_filterAlpha, 1);
  assert.equal(pool.getStats().inUse, 0, 'snapshot FBO released');
  assert.deepEqual(env.errors, []);
});

test('M567: blur boundary stays a separate stage; colour steps still share one composite pass', () => {
  const { env, pool, pass } = setupPass();
  const item = stringFilterItem('brightness(1.2) contrast(0.9) blur(2px)');
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  const colourDraws = filterDraws(env);
  assert.equal(colourDraws.length, 1, 'only one colour composite pass');
  assert.equal(colourDraws[0].uniforms.u_filterStepCount, 2);
  // blur chain (copy + dual-kawase down/up passes) + 1 colour composite.
  assert.ok(res.passCount >= 6, `blur chain ran (${res.passCount})`);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M567: a CSS string filter seat is kernel-parsed exactly once per item', () => {
  const { env, pool, pass } = setupPass();
  const item = stringFilterItem('brightness(1.1) contrast(1.2)');
  counting.resetParseCalls();
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, true);
  assert.equal(counting.getParseCalls(), 1, 'string filter seat parsed once (baseline re-parsed 3x)');
  const draw = filterDraws(env).at(-1);
  assert.equal(draw.uniforms.u_filterStepCount, 2);
  // Matrices uploaded still match the canonical per-function matrices.
  const mats = draw.uniforms.u_filterMatrixData;
  const expectBrightness = [1.1, 0, 0, 0, 1.1, 0, 0, 0, 1.1];
  for (let i = 0; i < 9; i += 1) {
    assert.ok(Math.abs(mats[i] - expectBrightness[i]) < 1e-6, `brightness matrix[${i}]`);
  }
  assert.ok(Math.abs(mats[9] - 1.2) < 1e-6);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M567: repeated apply calls reuse the pooled snapshot FBO with bounded allocations', () => {
  const { env, pool, pass } = setupPass();
  const item = stringFilterItem('brightness(1.1) contrast(1.2)');
  const before = pool.getStats().allocationCount;
  for (let i = 0; i < 4; i += 1) {
    counting.resetParseCalls();
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, true);
    assert.equal(counting.getParseCalls(), 1);
    assert.equal(pool.getStats().inUse, 0);
  }
  const after = pool.getStats();
  assert.equal(after.allocationCount, before + 1, 'snapshot bucket allocated once and reused across calls');
  assert.ok(after.reuseCount >= 3, `pool reused the bucket (${after.reuseCount})`);
  assert.deepEqual(env.errors, []);
});

test('M567: 3x3 matrix uniform scratch buffer does not alias between consecutive draws', () => {
  const { env, pool, pass } = setupPass();
  const items = [
    stringFilterItem('brightness(1.1) contrast(1.2)', { nodeId: 1 }),
    stringFilterItem('brightness(1.1) contrast(1.2)', { nodeId: 2, bounds: [10, 20, 60, 30], rect: [10, 20, 60, 30] }),
  ];
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items } });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  const draws = filterDraws(env);
  assert.equal(draws.length, 2);
  const m0 = draws[0].uniforms.u_matrix;
  const m1 = draws[1].uniforms.u_matrix;
  assert.ok(Array.isArray(m0) && Array.isArray(m1));
  // Second draw translates to a different region; both matrices stay intact.
  assert.notDeepEqual(m0, m1, 'each draw uploads its own matrix snapshot');
  assert.equal(m0[8], 1);
  assert.equal(m1[8], 1);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
