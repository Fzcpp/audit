import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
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

const { normalizeGroupFilter, createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

// M750: per-frame prep allocations in group-layer.mjs.
// normalizeGroupFilter memoizes identical CSS filter strings into one frozen
// descriptor; uploadGroupFilterUniforms receives the compositor's shared
// uniform-location resolver directly instead of a freshly allocated closure.

function setup() {
  const env = createMockGL();
  env.gl.viewport(0, 0, 1280, 800);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  return { env, pool, comp };
}

test('M750 normalizeGroupFilter reuses one frozen descriptor per identical filter string', () => {
  const source = 'brightness(0.5) saturate(1.4)';
  const a = normalizeGroupFilter(source);
  const b = normalizeGroupFilter(source);
  assert.ok(a && typeof a === 'object');
  assert.equal(a, b, 'identical filter string returns the cached descriptor');
  assert.ok(Object.isFrozen(a));
  assert.equal(a.kind, 'filter-steps');
  assert.equal(a.stepCount, 2);
  assert.equal(a.steps.length, 2);
  assert.ok(a.steps.every((s) => Object.isFrozen(s) && Object.isFrozen(s.matrix) && Object.isFrozen(s.offset)));
  assert.ok(a.steps.every((s) => s.matrix.length === 9 && s.offset.length === 3));
  assert.ok(a.matrices instanceof Float32Array && a.matrices.length === 72);
  assert.ok(a.offsets instanceof Float32Array && a.offsets.length === 24);
  assert.equal(a.alpha, 1);
  assert.equal(a.filterAlpha, 1);
  assert.equal(a.clampEachStep, true);
  assert.equal(normalizeGroupFilter('brightness(1)'), null, 'identity string still collapses to null');
  assert.equal(normalizeGroupFilter('   '), null);
  const c = normalizeGroupFilter('brightness(0.25)');
  assert.ok(c && c !== a, 'distinct filter string gets its own descriptor');
});

test('M750 failing filter strings are not cached and keep throwing RangeError every call', () => {
  const tooLong = Array.from({ length: 9 }, () => 'brightness(0.9)').join(' ');
  assert.throws(() => normalizeGroupFilter(tooLong), RangeError);
  assert.throws(() => normalizeGroupFilter(tooLong), RangeError);
});

test('M750 filtered group frames share one descriptor and still upload filter uniforms', () => {
  const { env, comp } = setup();
  const draws = [];
  for (let i = 0; i < 4; i += 1) {
    const handle = comp.beginGroup({ opacity: 0.8, bounds: [10, 20, 120, 90], filter: 'brightness(0.5)' });
    draws.push(comp.endGroup(handle));
  }
  assert.ok(draws.every((p) => p.filter && p.filter.kind === 'filter-steps' && p.filter.stepCount === 1));
  assert.equal(draws[0].filter, draws[1].filter, 'descriptor reused across frames');
  assert.equal(draws[1].filter, draws[3].filter, 'descriptor reused across frames');
  const uniform1fv = env.callsTo('uniform1fv');
  assert.ok(uniform1fv.length >= 8, 'filter matrix/offset uniforms uploaded every frame');
  const stepCount = env.callsTo('uniform1i').filter((c) => c.args[1] === 1).length;
  assert.ok(stepCount >= 4, 'filter step count uploaded every frame');
  assert.equal(env.errors.length, 0);
  assert.equal(comp.getStats().leaked, 0);
});
