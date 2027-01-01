// M649: hotpath regression for filter-exec.mjs — bounded dual-kawase plan
// memo + shared read-only blur upload scratch. Pure Node (mock GL), no browser.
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

const { createElementFilterPass } = await import(srcModuleUrl('filter-exec.mjs'));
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

function setup() {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  return { env, pool, pass };
}

function copyDraws(env, from = 0) {
  return env.state.drawHistory.slice(from).map((draw) => {
    const uniforms = {};
    for (const [key, value] of Object.entries(draw.uniforms)) {
      uniforms[key] = Array.isArray(value) ? value.slice() : value;
    }
    return { viewport: draw.viewport.slice(), uniforms };
  });
}

function runPass(pass, env, item, extra = {}) {
  const from = env.state.drawHistory.length;
  const res = pass.composite({ viewport: VIEWPORT, plan: { items: [item] }, ...extra });
  return { res, draws: copyDraws(env, from) };
}

function assertArrayClose(actual, expected, eps, label) {
  assert.ok(Array.isArray(actual), `${label}: expected array, got ${typeof actual}`);
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    const diff = Math.abs(actual[i] - expected[i]);
    assert.ok(diff <= eps, `${label}[${i}]: expected ${expected[i]} ± ${eps}, got ${actual[i]}`);
  }
}

// Independent re-derivation of the dual-kawase chain's per-pass uniforms from
// the reference builder in blur.mjs (same numbers filter-exec must upload).
function kawaseReference(blurPx, levels, halfW, halfH) {
  const chain = buildDualKawasePasses(blurPx, levels, { width: halfW, height: halfH });
  const expected = [];
  let logicalW = halfW;
  let logicalH = halfH;
  for (const step of chain) {
    expected.push({
      offset: step.offset,
      texelSize: [1 / Math.max(1, logicalW), 1 / Math.max(1, logicalH)],
    });
    logicalW = Math.max(1, step.width !== undefined ? step.width : Math.ceil(halfW * step.scale));
    logicalH = Math.max(1, step.height !== undefined ? step.height : Math.ceil(halfH * step.scale));
  }
  return expected;
}

function assertKawaseChainDraws(draws, res) {
  const itemResult = res.items[0];
  const rw = itemResult.result.region[2];
  const rh = itemResult.result.region[3];
  const halfW = Math.max(1, Math.ceil(rw / 2));
  const halfH = Math.max(1, Math.ceil(rh / 2));
  const expected = kawaseReference(itemResult.result.blurPx, 2, halfW, halfH);
  const chainDraws = draws.filter((d) => d.uniforms.u_offset !== undefined);
  assert.equal(chainDraws.length, expected.length, 'dual-kawase chain draw count');
  assert.ok(expected.length >= 4, 'default 2-level kawase has down + up passes');
  for (let i = 0; i < expected.length; i += 1) {
    const u = chainDraws[i].uniforms;
    assert.ok(Math.abs(u.u_offset - expected[i].offset) <= 1e-12, `u_offset[${i}]: ${u.u_offset} vs ${expected[i].offset}`);
    assertArrayClose(u.u_texelSize, expected[i].texelSize, 1e-12, `u_texelSize[${i}]`);
    assert.ok(Array.isArray(u.u_uvRect) && u.u_uvRect.length === 4, `u_uvRect[${i}] shape`);
    assert.equal(u.u_uvRect[0], 0);
    assert.equal(u.u_uvRect[1], 0);
    assert.ok(u.u_uvRect[2] > 0 && u.u_uvRect[2] <= 1 + 1e-12, `uvRect[${i}].x1 in (0,1]: ${u.u_uvRect[2]}`);
    assert.ok(u.u_uvRect[3] > 0 && u.u_uvRect[3] <= 1 + 1e-12, `uvRect[${i}].y1 in (0,1]: ${u.u_uvRect[3]}`);
    assert.ok(Array.isArray(u.u_uvClamp) && u.u_uvClamp.length === 4, `u_uvClamp[${i}] shape`);
    for (const v of u.u_uvClamp) {
      assert.ok(Number.isFinite(v) && v >= -1e-9 && v <= 1 + 1e-9, `u_uvClamp[${i}] bounded: ${v}`);
    }
  }
  return chainDraws;
}

test('M649: dual-kawase blur uses memoized chain plan with bit-identical uploads across repeated runs', () => {
  const { env, pool, pass } = setup();
  const item = makeItem('blur(6px)');
  const first = runPass(pass, env, item);
  assert.equal(first.res.ok, true);
  assert.equal(first.res.appliedCount, 1);
  const chain1 = assertKawaseChainDraws(first.draws, first.res);
  assert.equal(chain1.length, 4, 'levels=2 kawase chain: 2 down + 2 up');
  const second = runPass(pass, env, item);
  assert.equal(second.res.ok, true);
  assert.deepEqual(second.draws, first.draws, 'cached plan yields bit-identical draws');
  const third = runPass(pass, env, item);
  assert.deepEqual(third.draws, first.draws, 'third call still identical');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('M649: blur upload scratch does not leak across items or polluted results/history', () => {
  const { env, pool, pass } = setup();
  const itemA = makeItem('blur(6px)', { bounds: [100, 50, 80, 40], rect: [100, 50, 80, 40] });
  const itemB = makeItem('blur(6px)', { bounds: [160, 100, 40, 20], rect: [160, 100, 40, 20] });
  const runA = runPass(pass, env, itemA);
  const runB = runPass(pass, env, itemB);
  assert.equal(runA.res.ok, true);
  assert.equal(runB.res.ok, true);
  const chainA = assertKawaseChainDraws(runA.draws, runA.res);
  const chainB = assertKawaseChainDraws(runB.draws, runB.res);
  // The two items have different region sizes, so their first chain-pass texel
  // sizes differ; a shared scratch that was not refreshed would replay A for B.
  assert.notDeepEqual(chainB[0].uniforms.u_texelSize, chainA[0].uniforms.u_texelSize);
  // Mutate every returned array of the last result plus the recorded uniform
  // copies in draw history: neither may pollute the next run.
  const resB = runB.res;
  resB.items[0].result.region[0] = -999;
  resB.items[0].result.contentRect[0] = -999;
  resB.items[0].result.extent[0] = -999;
  resB.items[0].region[0] = -999;
  resB.items[0].bounds[0] = -999;
  resB.items[0].radius[0] = -999;
  resB.items[0].unsupported.push('poison');
  resB.passOrder[0] = 'poison';
  resB.snapshotSources.push('poison');
  for (const d of env.state.drawHistory) {
    for (const v of Object.values(d.uniforms)) {
      if (Array.isArray(v)) v.fill(-12345);
    }
  }
  const runB2 = runPass(pass, env, itemB);
  assert.equal(runB2.res.ok, true);
  assert.deepEqual(runB2.draws, runB.draws, 'mutating results and recorded uniforms must not pollute the next run');
  assert.notEqual(runB2.res.items[0].result.region, resB.items[0].result.region, 'fresh result arrays per run');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('M649: gaussian blur reuses constant u_step arrays and stable weights across repeated calls', () => {
  const { env, pool, pass } = setup();
  const item = makeItem('blur(6px)');
  const run = () => runPass(pass, env, item, { algorithm: 'gaussian' });
  const first = run();
  assert.equal(first.res.ok, true);
  assert.equal(first.res.algorithm, 'gaussian');
  const rw = first.res.items[0].result.region[2];
  const rh = first.res.items[0].result.region[3];
  const blurPx = first.res.items[0].result.blurPx;
  const sigma = blurPx / 2;
  const radiusCap = Math.min(64, Math.ceil(sigma * 3));
  const refWeights = buildSeparableKernelUpload(sigma, radiusCap);
  const refRadius = Math.min(64, Math.max(1, (refWeights.length - 1) >> 1));
  const gDraws = first.draws.filter((d) => d.uniforms.u_weights !== undefined);
  assert.equal(gDraws.length, 2, 'gaussianH + gaussianV');
  assert.deepEqual(gDraws[0].uniforms.u_step, [1, 0], 'horizontal gaussian steps along X');
  assert.deepEqual(gDraws[1].uniforms.u_step, [0, 1], 'vertical gaussian steps along Y');
  for (const d of gDraws) {
    assertArrayClose(d.uniforms.u_weights, Array.from(refWeights), 1e-7, 'u_weights');
    assert.equal(d.uniforms.u_radius, refRadius);
    assertArrayClose(d.uniforms.u_texelSize, [1 / Math.max(1, rw), 1 / Math.max(1, rh)], 1e-12, 'u_texelSize');
  }
  const second = run();
  assert.deepEqual(second.draws, first.draws, 'repeated gaussian run is identical');
  for (const d of second.draws) {
    if (Array.isArray(d.uniforms.u_step)) d.uniforms.u_step[0] = -7;
  }
  const third = run();
  assert.deepEqual(third.draws, first.draws, 'mutating recorded u_step copies leaves the constants intact');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('M649: bounded dual-kawase plan memo still matches the reference chain after eviction', () => {
  const { env, pool, pass } = setup();
  const distinctKeys = 70; // exceeds the 64-entry plan memo bound
  for (let i = 0; i < distinctKeys; i += 1) {
    const blur = 2 + i * 0.5;
    const item = makeItem(`blur(${blur}px)`);
    const { res, draws } = runPass(pass, env, item);
    assert.equal(res.ok, true, `blur(${blur}px) applied`);
    assert.equal(res.appliedCount, 1);
    assertKawaseChainDraws(draws, res);
  }
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});
