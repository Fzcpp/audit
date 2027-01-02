import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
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
import {
  computeBackdropComposite,
  runBackdropPass,
} from '../../src/air-composite/blur.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import {
  applyFilterMatrix,
  buildFilterMatrix,
  buildFilterState,
  multiplyColorMatrices,
} from '../../src/air-composite/filters.mjs';

// M826 follow-ups (M797/M769/M765/M746 lineage): ctx-level blur-control
// forwarding, filter opacity-option validation, public matrix-helper
// fail-closed validation, and reference-composite / runBackdropPass
// null-opacity parity. Each test pins a gap reproduced against the
// pre-fix tree (see out/m826-air-composite/report.md).

const ITEM = { bounds: [10, 10, 50, 50], rect: [10, 10, 50, 50], blur: 4, radius: 0, opacity: 1 };
const VIEWPORT = { width: 400, height: 300 };

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

function recordingPass(env, pool) {
  const seen = [];
  const pass = createBackdropBlurPass({
    gl: env.gl,
    fboPool: pool,
    blur: (opts) => {
      seen.push({
        tintColor: opts.tintColor,
        earlyRelease: opts.earlyRelease,
        levels: opts.levels,
        algorithm: opts.algorithm,
      });
      return { passCount: 1 };
    },
  });
  return { pass, seen };
}

test('m826 ctx blur controls: pass.composite(ctx) forwards tint/earlyRelease/levels/algorithm', () => {
  const { env, pool } = makeEnv();
  const { pass, seen } = recordingPass(env, pool);

  const res = pass.composite(
    { plan: { items: [ITEM] }, viewport: VIEWPORT, tintColor: [255, 0, 0, 0.5], earlyRelease: true, levels: 5, algorithm: 'gaussian' },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(seen[0].tintColor, [1, 0, 0, 0.5]);
  assert.equal(seen[0].earlyRelease, true);
  assert.equal(seen[0].levels, 5);
  assert.equal(seen[0].algorithm, 'gaussian');

  // Explicit call opts keep precedence over ctx values.
  seen.length = 0;
  const res2 = pass.composite(
    { plan: { items: [ITEM] }, viewport: VIEWPORT, tintColor: [255, 0, 0, 0.5], levels: 5 },
    { tintColor: [0, 255, 0, 0.25], levels: 3 },
  );
  assert.equal(res2.ok, true);
  assert.deepEqual(seen[0].tintColor, [0, 1, 0, 0.25]);
  assert.equal(seen[0].levels, 3);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('m826 ctx blur controls: pipeline ctx forwards tint/earlyRelease/levels/algorithm, call opts win', () => {
  const { env, pool } = makeEnv();
  const seen = [];
  const pipe = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    blur: (opts) => {
      seen.push({
        tintColor: opts.tintColor,
        earlyRelease: opts.earlyRelease,
        levels: opts.levels,
        algorithm: opts.algorithm,
      });
      return { passCount: 1 };
    },
  });

  const viaCtx = pipe.composite({
    plan: { backdropBlurs: [ITEM] },
    viewport: VIEWPORT,
    tintColor: [255, 0, 0, 0.5],
    earlyRelease: true,
    levels: 5,
    algorithm: 'gaussian',
  });
  assert.equal(viaCtx.ok, true);
  assert.deepEqual(seen[0].tintColor, [1, 0, 0, 0.5]);
  assert.equal(seen[0].earlyRelease, true);
  assert.equal(seen[0].levels, 5);
  assert.equal(seen[0].algorithm, 'gaussian');

  // Explicit per-call opts keep precedence over ctx values.
  seen.length = 0;
  const viaCall = pipe.composite(
    { plan: { backdropBlurs: [ITEM] }, viewport: VIEWPORT, levels: 5, tintColor: [255, 0, 0, 0.5] },
    { levels: 3, tintColor: [0, 255, 0, 0.25] },
  );
  assert.equal(viaCall.ok, true);
  assert.equal(seen[0].levels, 3);
  assert.deepEqual(seen[0].tintColor, [0, 1, 0, 0.25]);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('m826 snapshot present: ctx-level tint/levels/algorithm reach the executor; earlyRelease stays forced off', () => {
  const { env, pool } = makeEnv();
  const { pass, seen } = recordingPass(env, pool);
  const snap = pass.snapshot(
    { plan: { items: [ITEM] }, backdropItems: [{ item: ITEM, itemIndex: 0 }], viewport: VIEWPORT },
    { viewport: VIEWPORT },
  );
  assert.equal(snap.ok, true);

  const res = snap.present(
    { plan: { items: [ITEM] }, backdropItems: [{ item: ITEM, itemIndex: 0 }], viewport: VIEWPORT, tintColor: [255, 0, 0, 0.5], levels: 7, algorithm: 'gaussian' },
    {},
  );
  assert.equal(res.ok, true);
  assert.deepEqual(seen[0].tintColor, [1, 0, 0, 0.5]);
  assert.equal(seen[0].levels, 7);
  assert.equal(seen[0].algorithm, 'gaussian');
  assert.equal(seen[0].earlyRelease, false, 'snapshot texture must outlive the present pass');

  assert.equal(pool.getStats().inUse, 0, 'present releases the snapshot lease');
  assert.equal(env.errors.length, 0);
});

test('m826 filters: buildFilterState opacity option fails closed; missing defaults to 1', () => {
  assert.throws(() => buildFilterState('brightness(2)', { opacity: NaN }), RangeError);
  assert.throws(() => buildFilterState('brightness(2)', { opacity: Infinity }), RangeError);
  assert.throws(() => buildFilterState('brightness(2)', { opacity: 'garbage' }), RangeError);
  assert.equal(buildFilterState('brightness(2)', { opacity: null }).alpha, 1);
  assert.equal(buildFilterState('brightness(2)', { opacity: undefined }).alpha, 1);
  assert.equal(buildFilterState('brightness(2)').alpha, 1);
  assert.equal(buildFilterState('brightness(2)', { opacity: 0.5 }).alpha, 0.5);
  assert.equal(buildFilterState('brightness(2)', { opacity: 2 }).alpha, 1, 'finite out-of-range still clamps');
});

test('m826 filters: multiplyColorMatrices fails closed on malformed inputs', () => {
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  assert.deepEqual(multiplyColorMatrices([2, 0, 0, 0, 2, 0, 0, 0, 2], identity), [2, 0, 0, 0, 2, 0, 0, 0, 2]);
  assert.throws(() => multiplyColorMatrices([NaN, 0, 0, 0, 1, 0, 0, 0, 1], identity), RangeError);
  assert.throws(() => multiplyColorMatrices(identity, [1, 0, 0, 0, 1, 0, 0, 0, Infinity]), RangeError);
  assert.throws(() => multiplyColorMatrices([1, 0], identity), TypeError);
  assert.throws(() => multiplyColorMatrices(null, identity), TypeError);
  assert.throws(() => multiplyColorMatrices(identity, 'nope'), TypeError);
});

test('m826 reference composite: null opacity/coverage default to 1; present non-finite channels fail closed', () => {
  const bg = [1, 0, 0, 1];
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: 1, opacity: null }),
    [1, 0, 0, 1],
    'explicit null opacity keeps the default of 1',
  );
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: null, opacity: 1 }),
    [1, 0, 0, 1],
    'explicit null coverage keeps the default of 1',
  );
  assert.deepEqual(
    computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: undefined, opacity: undefined }),
    [1, 0, 0, 1],
  );
  assert.throws(() => computeBackdropComposite({ bg: [NaN, 0, 0, 1], tintColor: [0, 0, 0, 0], coverage: 1, opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: [0, 0, 0, NaN], coverage: 1, opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: NaN, opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: [0, 0, 0, 0], coverage: 1, opacity: 'garbage' }), RangeError);
  // Missing tint/bg channels still degrade to 0 (documented defaults).
  assert.deepEqual(
    computeBackdropComposite({ bg: [undefined, 0, 0, 1], tintColor: [0, 0, 0, 0], coverage: 1, opacity: 1 }),
    [0, 0, 0, 1],
  );
});

test('m826 runBackdropPass: explicit null opacity defaults to 1 instead of compositing at 0', () => {
  const { env, pool } = makeEnv();
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [0, 0, 10, 10],
    blurPx: 0,
    opacity: null,
    viewportWidth: 100,
    viewportHeight: 100,
  });
  const compDraws = env.state.drawHistory.filter((d) => d.uniforms.u_opacity !== undefined);
  assert.equal(compDraws.length, 1);
  assert.equal(compDraws[0].uniforms.u_opacity, 1);
  assert.equal(res.drawCalls, 1);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});
