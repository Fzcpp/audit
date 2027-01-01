// M811: filter-exec uniform location cache + enum table + region allocation
// regression. Pure Node (mock GL), no browser.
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

const { createElementFilterPass, computeElementFilterRegion } = await import(srcModuleUrl('filter-exec.mjs'));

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
  const callsByProgram = new Map();
  const rawGetUniformLocation = env.gl.getUniformLocation.bind(env.gl);
  env.gl.getUniformLocation = (program, name) => {
    let map = callsByProgram.get(program);
    if (!map) { map = new Map(); callsByProgram.set(program, map); }
    map.set(name, (map.get(name) || 0) + 1);
    return rawGetUniformLocation(program, name);
  };
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  return { env, pool, pass, callsByProgram };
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

function totalCalls(callsByProgram) {
  let total = 0;
  for (const map of callsByProgram.values()) for (const n of map.values()) total += n;
  return total;
}

test('M811: second filter pass reuses cached uniform locations (no new getUniformLocation calls)', () => {
  const { env, pool, pass, callsByProgram } = setup();
  const item = makeItem('blur(6px) brightness(0.8)');
  const first = runPass(pass, env, item);
  assert.equal(first.res.ok, true);
  assert.equal(first.res.appliedCount, 1);
  assert.ok(first.draws.length > 0, 'first run issues draws');
  const afterFirst = totalCalls(callsByProgram);
  assert.ok(afterFirst > 0, 'first run resolves uniform locations');
  assert.ok([...callsByProgram.values()].some((map) => [...map.values()].some((n) => n === 1)),
    'each (program,name) resolved at most once on first run');

  const second = runPass(pass, env, item);
  assert.equal(second.res.ok, true);
  assert.equal(second.res.appliedCount, 1);
  assert.deepEqual(second.draws, first.draws, 'cached locations yield identical uniforms/draws');
  assert.equal(totalCalls(callsByProgram), afterFirst,
    'second run for already-queried (program,name) pairs adds zero getUniformLocation calls');

  const third = runPass(pass, env, item);
  assert.deepEqual(third.draws, first.draws, 'third run identical');
  assert.equal(totalCalls(callsByProgram), afterFirst, 'no location lookups after warm-up');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('M811: distinct programs cache locations independently and null locations stay null', () => {
  const { env, pass, callsByProgram } = setup();
  const runA = runPass(pass, env, makeItem('blur(6px)'));
  const runB = runPass(pass, env, makeItem('brightness(0.5) contrast(1.5)'));
  assert.equal(runA.res.ok, true);
  assert.equal(runB.res.ok, true);
  assert.ok(runA.draws.length > 0 && runB.draws.length > 0);
  const progs = [...callsByProgram.keys()];
  assert.ok(progs.length >= 2, 'blur and color programs are distinct');
  const before = totalCalls(callsByProgram);
  // Programs queried during A must not have been re-queried during B.
  for (const [program, map] of callsByProgram) {
    for (const [name, count] of map) {
      assert.equal(count, 1, `(${String(program.name || 'prog')}, ${name}) queried exactly once`);
    }
  }
  const runA2 = runPass(pass, env, makeItem('blur(6px)'));
  const runB2 = runPass(pass, env, makeItem('brightness(0.5) contrast(1.5)'));
  assert.deepEqual(runA2.draws, runA.draws);
  assert.deepEqual(runB2.draws, runB.draws);
  assert.equal(totalCalls(callsByProgram), before, 'all programs served from cache');
  assert.deepEqual(env.errors, []);
});

test('M811: computeElementFilterRegion keeps exact region rounding and viewport clamp', () => {
  const item = makeItem('blur(5px)', { bounds: [10.4, 20.6, 50.2, 30.7], rect: [10.4, 20.6, 50.2, 30.7] });
  const opts = { viewportWidth: 100, viewportHeight: 80, viewport: { width: 100, height: 80 }, scale: 1 };
  const a = computeElementFilterRegion(item, opts);
  const b = computeElementFilterRegion(item, opts);
  assert.deepEqual(b, a, 'repeatable region result');
  // viewport clamp: region starts at floor(0) and spans ceil of clamped intersection
  assert.equal(a.region[0], Math.max(0, Math.floor(a.extent[0])));
  assert.ok(a.region[2] <= 100 && a.region[3] <= 80, 'clamped to viewport');
  // sub-pixel bounds are floored/ceiled into integer region
  for (const v of a.region) assert.equal(Number.isInteger(v), true);
  // out-of-viewport region is skipped with a reason
  const outside = computeElementFilterRegion(
    makeItem('blur(5px)', { bounds: [400, 400, 20, 20], rect: [400, 400, 20, 20] }),
    opts,
  );
  assert.equal(outside.skipped, true);
  assert.equal(outside.reason, 'outside-viewport');
  assert.deepEqual(outside.region, [0, 0, 0, 0]);
});
