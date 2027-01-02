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
import {
  applyFilterMatrix,
  buildFilterMatrix,
  buildFilterState,
  multiplyColorMatrices,
} from '../../src/air-composite/filters.mjs';

// M826 round-2 (rev-m826-r1 p2-4items): the round-1 "present garbage fails
// closed" contracts still let ''/[]/[x]/true (and numeric strings in the
// reference composite) through Number() coercion, null bg/tintColor arrays
// crashed opaquely, descriptor-level alpha:null folded to 0, and the ctx
// `clip` alias was not mirrored. Each test pins one probed residual; the
// pinned numeric-string offset behaviour (filters.test.mjs) stays green.

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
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
      seen.push({ region: opts.region });
      return { passCount: 1 };
    },
  });
  return { pass, seen };
}

test('m826-r2 #1 filters: coercible garbage opacity/alpha/matrix entries fail closed', () => {
  // buildFilterState opacity option: ''/[] folded to alpha 0, [0.5]/true to 0.5/1.
  assert.throws(() => buildFilterState('brightness(2)', { opacity: '' }), RangeError);
  assert.throws(() => buildFilterState('brightness(2)', { opacity: [] }), RangeError);
  assert.throws(() => buildFilterState('brightness(2)', { opacity: [0.5] }), RangeError);
  assert.throws(() => buildFilterState('brightness(2)', { opacity: true }), RangeError);
  assert.throws(() => buildFilterState('brightness(2)', { opacity: {} }), RangeError);
  // Strictly numeric strings stay accepted (pinned offset behaviour family).
  assert.equal(buildFilterState('brightness(2)', { opacity: '0.5' }).alpha, 0.5);
  assert.equal(buildFilterState('brightness(2)', { opacity: 0.5 }).alpha, 0.5);

  // Descriptor alpha (both builder paths).
  assert.throws(() => buildFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0] }], alpha: '' }), RangeError);
  assert.throws(() => buildFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0] }], alpha: true }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: IDENTITY, alpha: [0.5] }), RangeError);

  // Step alpha, matrix entries, offset entries.
  assert.throws(() => buildFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0], alpha: '' }] }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: [true, 0, 0, 0, 1, 0, 0, 0, 1] }), RangeError);
  assert.throws(() => buildFilterMatrix(['', 0, 0, 0, 1, 0, 0, 0, 1]), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: IDENTITY, offset: [true, 0, 0] }), RangeError);
  // Pinned: numeric-string offsets remain accepted.
  assert.deepEqual(buildFilterMatrix({ matrix: IDENTITY, offsets: ['0', '0', '1'] }).composed.offset, [0, 0, 1]);

  // multiplyColorMatrices operands via finiteStepArray.
  assert.throws(() => multiplyColorMatrices(['', 0, 0, 0, 1, 0, 0, 0, 1], IDENTITY), RangeError);
  assert.throws(() => multiplyColorMatrices(IDENTITY, [true, 0, 0, 0, 1, 0, 0, 0, 1]), RangeError);
  assert.throws(() => multiplyColorMatrices(IDENTITY, [[2], 0, 0, 0, 1, 0, 0, 0, 1]), RangeError);

  // applyFilterMatrix: rgb/offset/alpha channels.
  assert.throws(() => applyFilterMatrix(IDENTITY, ['', 0, 0]), RangeError);
  assert.throws(() => applyFilterMatrix(IDENTITY, [true, 0, 0]), RangeError);
  assert.throws(() => applyFilterMatrix(IDENTITY, [1, 1, 1], [true, 0, 0]), RangeError);
  assert.throws(() => applyFilterMatrix(IDENTITY, [1, 1, 1], undefined, ''), RangeError);
  assert.throws(() => applyFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0], alpha: '' }] }, [1, 1, 1]), RangeError);
});

test('m826-r2 #1 blur: reference composite and runBackdropPass reject coercible garbage', () => {
  const bg = [1, 0, 0, 1];
  const tint = [0, 0, 0, 0];
  assert.throws(() => computeBackdropComposite({ bg, tintColor: tint, coverage: true, opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: tint, coverage: '', opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: tint, coverage: 1, opacity: [0.5] }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: tint, coverage: 1, opacity: true }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg: ['1', 0, 0, 1], tintColor: tint, coverage: 1, opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: [0, 0, 0, '0.5'], coverage: 1, opacity: 1 }), RangeError);
  assert.throws(() => computeBackdropComposite({ bg, tintColor: [true, 0, 0, 0], coverage: 1, opacity: 1 }), RangeError);
  // Genuine numbers still compose (round-1 pins kept).
  assert.deepEqual(computeBackdropComposite({ bg, tintColor: tint, coverage: 1, opacity: 1 }), [1, 0, 0, 1]);

  const { env, pool } = makeEnv();
  const base = { gl: env.gl, fboPool: pool, region: [0, 0, 10, 10], blurPx: 0, viewportWidth: 100, viewportHeight: 100 };
  assert.throws(() => runBackdropPass({ ...base, opacity: '' }), RangeError);
  assert.throws(() => runBackdropPass({ ...base, opacity: [0.5] }), RangeError);
  assert.throws(() => runBackdropPass({ ...base, opacity: true }), RangeError);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.errors.length, 0);
});

test('m826-r2 #2 reference composite: null bg/tintColor arrays default to zeros instead of an opaque TypeError', () => {
  assert.deepEqual(
    computeBackdropComposite({ bg: null, tintColor: [0, 0, 0, 0], coverage: 1, opacity: 1 }),
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    computeBackdropComposite({ bg: [1, 0, 0, 1], tintColor: null, coverage: 1, opacity: 1 }),
    [1, 0, 0, 1],
  );
  assert.deepEqual(
    computeBackdropComposite({ bg: null, tintColor: null, coverage: 1, opacity: 1 }),
    [0, 0, 0, 0],
  );
  // Undefined arrays keep the same documented defaults.
  assert.deepEqual(
    computeBackdropComposite({ bg: undefined, tintColor: undefined, coverage: 1, opacity: 1 }),
    [0, 0, 0, 0],
  );
});

test('m826-r2 #3 descriptors: alpha:null is missing (-> 1) on every read path', () => {
  assert.equal(
    buildFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0], alpha: 1 }], alpha: null }).alpha,
    1,
    'stepwise descriptor alpha:null',
  );
  assert.equal(
    buildFilterMatrix({ matrix: IDENTITY, offset: [0, 0, 0], alpha: null }).alpha,
    1,
    'matrix descriptor alpha:null',
  );
  const arrayMeta = [...IDENTITY];
  arrayMeta.alpha = null;
  assert.equal(buildFilterMatrix(arrayMeta).alpha, 1, '9-element array metadata alpha:null');

  // applyFilterMatrix: explicit null alpha and descriptor alpha:null both
  // resolve to the no-filter-alpha default instead of Number(null) === 0.
  assert.deepEqual(applyFilterMatrix(IDENTITY, [1, 1, 1], undefined, null), [1, 1, 1]);
  assert.deepEqual(
    applyFilterMatrix({ steps: [{ matrix: IDENTITY, offset: [0, 0, 0], alpha: 1 }], alpha: null }, [1, 1, 1]),
    [1, 1, 1],
  );
  // Explicit finite alpha still wins over the descriptor.
  assert.deepEqual(applyFilterMatrix(IDENTITY, [1, 1, 1], undefined, 0.5), [0.5, 0.5, 0.5, 0.5]);
});

test('m826-r2 #4 ctx clip alias: composite(ctx) and present(ctx) honour ctx.clip like ctx.clipRect', () => {
  const { env, pool } = makeEnv();
  const { pass, seen } = recordingPass(env, pool);

  // ctx `clip` now limits the region exactly like ctx `clipRect`.
  pass.composite({ plan: { items: [ITEM] }, viewport: VIEWPORT, clip: [0, 0, 20, 20] });
  assert.deepEqual(seen[0].region, [10, 10, 10, 10]);
  seen.length = 0;
  pass.composite({ plan: { items: [ITEM] }, viewport: VIEWPORT, clipRect: [0, 0, 20, 20] });
  assert.deepEqual(seen[0].region, [10, 10, 10, 10]);
  // No clip anywhere: the full item region runs.
  seen.length = 0;
  pass.composite({ plan: { items: [ITEM] }, viewport: VIEWPORT });
  assert.deepEqual(seen[0].region, [10, 10, 50, 50]);
  // Explicit call opts keep precedence over ctx `clip`.
  seen.length = 0;
  pass.composite(
    { plan: { items: [ITEM] }, viewport: VIEWPORT, clip: [0, 0, 20, 20] },
    { clipRect: [0, 0, 30, 30] },
  );
  assert.deepEqual(seen[0].region, [10, 10, 20, 20]);

  // Snapshot present(ctx): ctx `clip` is mirrored into the present pass.
  const snap1 = pass.snapshot(
    { plan: { items: [ITEM] }, backdropItems: [{ item: ITEM, itemIndex: 0 }], viewport: VIEWPORT },
    { viewport: VIEWPORT },
  );
  seen.length = 0;
  snap1.present(
    { plan: { items: [ITEM] }, backdropItems: [{ item: ITEM, itemIndex: 0 }], viewport: VIEWPORT, clip: [0, 0, 20, 20] },
    {},
  );
  assert.deepEqual(seen[0].region, [10, 10, 10, 10]);
  assert.equal(pool.getStats().inUse, 0, 'present releases snap1 lease');

  const snap2 = pass.snapshot(
    { plan: { items: [ITEM] }, backdropItems: [{ item: ITEM, itemIndex: 0 }], viewport: VIEWPORT },
    { viewport: VIEWPORT },
  );
  seen.length = 0;
  snap2.present(
    { plan: { items: [ITEM] }, backdropItems: [{ item: ITEM, itemIndex: 0 }], viewport: VIEWPORT, clipRect: [0, 0, 20, 20] },
    {},
  );
  assert.deepEqual(seen[0].region, [10, 10, 10, 10]);
  assert.equal(pool.getStats().inUse, 0, 'present releases snap2 lease');

  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.errors.length, 0);
});
