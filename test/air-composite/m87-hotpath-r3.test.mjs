import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createElementFilterPass } from '../../src/air-composite/filter-exec.mjs';
import { createLayerCompositor } from '../../src/air-composite/group-layer.mjs';
import {
  buildSeparableKernel,
  buildSeparableKernelUpload,
} from '../../src/air-composite/blur.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';

const valueCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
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

// M87 (composite-hotpath round 3, after M36/M55): the remaining steady-state
// allocations on the gaussian blur hot path were (1) a fresh kernel copy plus
// two Float32Array conversions per frame (one per gaussianH/V pass), (2) a
// fresh getUniformLocation round-trip inside setUniform1iRequired's proof
// fallback on every required upload, and (3) fresh zero Float32Arrays for the
// no-filter group uploads. Steady frames must now issue zero
// getUniformLocation calls, reuse one read-only upload view per kernel, and
// keep GL state parity (clearColor/blend/caps/program/viewport restored).

function countUniformLocation(env) {
  const gl = env.gl;
  const original = gl.getUniformLocation;
  let total = 0;
  gl.getUniformLocation = function countedGetUniformLocation(program, name) {
    total += 1;
    return original.apply(this, arguments);
  };
  return {
    total: () => total,
    reset() { total = 0; },
    restore() { gl.getUniformLocation = original; },
  };
}

function makeBackdropItem() {
  return {
    kind: 1,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [40, 50, 80, 60],
    rect: [40, 50, 80, 60],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
    clipRect: null,
  };
}

test('m87 kernel upload: shared view per (sigma,radius), values match the public kernel, invalid input still throws', () => {
  const a = buildSeparableKernelUpload(2.5, 8);
  const b = buildSeparableKernelUpload(2.5, 8);
  assert.equal(a, b, 'identical inputs return the same shared upload view');
  assert.ok(a instanceof Float32Array);
  const pub = buildSeparableKernel(2.5, 8);
  assert.equal(a.length, pub.length);
  for (let i = 0; i < pub.length; i += 1) {
    assert.equal(a[i], Math.fround(pub[i]), `tap ${i} matches the public kernel`);
  }
  assert.notEqual(buildSeparableKernelUpload(2.5, 7), a, 'different radius is a different view');
  assert.throws(() => buildSeparableKernelUpload(Number.NaN), RangeError);
  assert.throws(() => buildSeparableKernelUpload(1.5, 999), RangeError);
  // Public copy contract is untouched by the shared upload view.
  const first = buildSeparableKernel(1.5, 3);
  first[0] = 999;
  assert.notEqual(buildSeparableKernel(1.5, 3)[0], 999, 'public kernel still copy-isolated');
});

test('m87 backdrop gaussian: steady frame issues zero getUniformLocation and restores caller GL state', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(3, 4, 310, 230);
  gl.clearColor(0.25, 0.5, 0.75, 1);
  gl.enable(GL.BLEND);
  gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);
  gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_ADD);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, algorithm: 'gaussian' });
  const locations = countUniformLocation(env);

  const warm = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));

  locations.reset();
  const res = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(locations.total(), 0, 'steady gaussian frame resolves no uniform locations');
  assert.deepEqual(env.state.clearColor, [0.25, 0.5, 0.75, 1], 'clearColor parity');
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO], 'blendFunc parity');
  assert.equal(env.state.enabled.has(GL.BLEND), true, 'BLEND cap parity');
  assert.deepEqual(env.state.viewport, [3, 4, 310, 230], 'viewport parity');
  assert.equal(env.state.currentProgram, null, 'caller program (none) restored');
  assert.equal(pool.getStats().inUse, 0, 'pool leak-free');
  assert.deepEqual(env.errors, []);
  locations.restore();
});

test('m87 filter blur: steady frame issues zero getUniformLocation', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl, fboPool: pool });
  const state = buildFilterState('blur(4px) brightness(1.2)');
  const makeItem = () => ({
    kind: 6,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.8,
    blur: state.blurPx,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: state.blurPx,
      blurPx: state.blurPx,
      steps: state.steps,
      alpha: state.alpha,
      filterAlpha: state.filterAlpha,
      needsOffscreenPass: state.needsOffscreenPass,
      supported: state.supported,
      unsupported: state.unsupported,
      state,
    },
  });
  const makeCtx = () => ({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [makeItem()], viewport: { width: 320, height: 240, dpr: 1 } },
  });
  const locations = countUniformLocation(env);

  const warm = pass.composite(makeCtx());
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));

  locations.reset();
  const res = pass.composite(makeCtx());
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(locations.total(), 0, 'steady filter-blur frame resolves no uniform locations');
  assert.equal(pool.getStats().inUse, 0, 'pool leak-free');
  assert.deepEqual(env.errors, []);
  locations.restore();
});

test('m461 steady blur frame: same-value required uniform repeats issue zero getUniform readbacks', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool, algorithm: 'gaussian' });

  // Warm frame: the mock has no getUniform, so add a counting readback channel
  // over the program's recorded uniform values to mirror real WebGL2.
  let readbacks = 0;
  gl.getUniform = (program, loc) => {
    readbacks += 1;
    return program && program.uniformValues instanceof Map
      ? program.uniformValues.get(loc && loc.name)
      : undefined;
  };
  const warm = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.ok(readbacks >= 1, 'warm frame proves the required uniform through getUniform');

  readbacks = 0;
  const res = pass.apply({ items: [makeBackdropItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(readbacks, 0, 'steady gaussian frame issues zero getUniform readbacks for the same value');
  assert.equal(pool.getStats().inUse, 0, 'pool leak-free');
  assert.deepEqual(env.errors, []);
});

test('m87 group no-filter: endGroup uploads the shared zero filter uniforms and restores caller state', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl, fboPool: pool });
  const locations = countUniformLocation(env);

  const runGroup = () => {
    const h = comp.beginGroup({ opacity: 0.9, bounds: [10, 10, 100, 60] });
    return comp.endGroup(h);
  };
  runGroup();
  assert.equal(env.state.drawHistory.length, 1, 'warm group composite drew once');

  // Spy on the raw uniform1fv payloads: the no-filter matrices/offsets must
  // be the shared zero views (identical reference across frames), all zero.
  const payloads = [];
  const original1fv = gl.uniform1fv;
  gl.uniform1fv = function recordingUniform1fv(loc, v) {
    payloads.push(v);
    return original1fv.apply(this, arguments);
  };
  locations.reset();
  env.state.drawHistory.length = 0;
  runGroup();
  gl.uniform1fv = original1fv;
  assert.equal(locations.total(), 0, 'steady group composite resolves no uniform locations');
  const zeroPayloads = payloads.filter((v) => v instanceof Float32Array && v.length >= 24 && v.every((x) => x === 0));
  assert.ok(zeroPayloads.length >= 2, 'no-filter matrices+offsets were uploaded');
  // Second frame reuses the identical views (no fresh zero allocations).
  const firstRefs = zeroPayloads.slice();
  payloads.length = 0;
  gl.uniform1fv = function recordingUniform1fv2(loc, v) {
    payloads.push(v);
    return original1fv.apply(this, arguments);
  };
  runGroup();
  gl.uniform1fv = original1fv;
  const secondRefs = payloads.filter((v) => v instanceof Float32Array && v.length >= 24 && v.every((x) => x === 0));
  assert.ok(secondRefs.length >= 2, 'second frame also uploads zero filter uniforms');
  assert.ok(firstRefs.some((v) => secondRefs.includes(v)), 'zero views are shared across frames');
  assert.deepEqual(env.errors, []);
  locations.restore();
});
