import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_PATH = fileURLToPath(new URL('../../src/air-composite/filter-exec.mjs', import.meta.url));

const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const {
  createElementFilterPass,
  computeElementFilterRegion,
  ELEMENT_FILTER_ERROR_CODES,
} = await import(srcModuleUrl('filter-exec.mjs'));

const VIEWPORT = { width: 320, height: 240, dpr: 1 };
const CODES = new Set(Object.values(ELEMENT_FILTER_ERROR_CODES));

function makeItem(filter, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 71,
    filter,
    opacity: 0.9,
    bounds: [60, 40, 70, 50],
    rect: [60, 40, 70, 50],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [0.8, 0.6, 0.4, 0.9],
    ...overrides,
  };
}

function makeHarness(factoryOpts = {}) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, ...factoryOpts });
  return { env, pool, pass };
}

function assertTypedFilterError(err, expectedCause) {
  assert.ok(
    err instanceof Error && (err instanceof RenderContractError || err instanceof TypeError || err instanceof RangeError),
    'throws typed Error instance',
  );
  assert.equal(err.name, 'ElementFilterPassError');
  assert.ok(CODES.has(err.code), `typed UPPER_SNAKE code in ELEMENT_FILTER_ERROR_CODES, got ${String(err.code)}`);
  if (expectedCause !== undefined) assert.equal(err.cause, expectedCause, 'preserves original cause');
}

test('ADR-037 filter-exec: BASE_SHA pinned and source contains no swallow catches or error-return legs', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const source = readFileSync(SRC_PATH, 'utf8');
  assert.ok(!source.includes('\r'), 'source is pure LF');
  assert.ok(!source.includes('Promise.resolve(res).catch(() => {})'), 'no thenable rejection swallow');
  assert.ok(!/catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*)?\s*\}/.test(source), 'no empty catch blocks');
  assert.ok(!source.includes('result.ok = false;\n      result.applied = false;'), 'no { ok: false } error return leg');

  const mutated = source.replace(
    '      throw wrapped;',
    '      if (!callOpts.throwOnError) return result;\n      throw wrapped;',
  );
  assert.notEqual(mutated, source, 'mutation applied');
  assert.ok(
    mutated.includes('if (!callOpts.throwOnError) return result;'),
    'mutation detector recognizes reintroduced error-return fallback',
  );
});

test('ADR-037 filter-exec: drawArrays fault throws typed error with cause and restores GL state even with errorMode return', () => {
  const { env, pool, pass } = makeHarness({ errorMode: 'return', throwOnError: false });
  const originalDrawArrays = env.gl.drawArrays;
  let drawCalls = 0;
  const injected = new Error('injected drawArrays GPU fault');
  env.gl.drawArrays = function (...args) {
    drawCalls += 1;
    throw injected;
  };
  let caught = null;
  const beforeViewport = env.state.viewport.slice();
  try {
    pass.apply([makeItem('blur(5px) brightness(1.2)')], {
      viewport: VIEWPORT,
      throwOnError: false,
      errorMode: 'return',
    });
  } catch (err) {
    caught = err;
  } finally {
    env.gl.drawArrays = originalDrawArrays;
  }
  assert.ok(caught, 'must throw instead of returning { ok: false } fallback result');
  assertTypedFilterError(caught, injected);
  assert.equal(caught.code, ELEMENT_FILTER_ERROR_CODES.PASS_FAILED);
  assert.ok(drawCalls >= 1, 'faulting draw was reached');
  assert.deepEqual(env.state.viewport, beforeViewport, 'GL viewport restored in finally');
  assert.equal(pool.getStats().inUse, 0, 'all pooled FBO handles released on failure');
  assert.equal(pass.getStats().failures, 1);
  pass.dispose();
});

test('ADR-037 filter-exec: throwing pool.release in cleanup is never swallowed into fallback', () => {
  const { env, pool, pass } = makeHarness();
  const injected = new Error('injected pool.release failure');
  pool.release = () => {
    throw injected;
  };
  let caught = null;
  try {
    pass.apply([makeItem('blur(4px)')], { viewport: VIEWPORT, throwOnError: false });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'pool.release failure propagates instead of being swallowed');
  assertTypedFilterError(caught);
  assert.equal(caught.cause, injected, 'cleanup release error preserved as cause of typed pass error');
  pass.dispose();
});

test('ADR-037 filter-exec: snapshot present failure still releases lease and propagates typed error', () => {
  const { env, pool, pass } = makeHarness();
  const snap = pass.snapshot({ viewport: VIEWPORT, filterItems: [makeItem('blur(4px)')] });
  assert.equal(snap.ok, true);
  assert.equal(pool.getStats().inUse, 1);
  const injected = new Error('injected present draw fault');
  const originalDrawArrays = env.gl.drawArrays;
  env.gl.drawArrays = () => {
    throw injected;
  };
  let caught = null;
  try {
    snap.present({ viewport: VIEWPORT, filterItems: [makeItem('blur(4px)')] }, { throwOnError: false });
  } catch (err) {
    caught = err;
  } finally {
    env.gl.drawArrays = originalDrawArrays;
  }
  assert.ok(caught, 'present propagates fault instead of returning fallback');
  assertTypedFilterError(caught, injected);
  assert.equal(pool.getStats().inUse, 0, 'snapshot FBO released via finally even when present throws');
  pass.dispose();
});

test('ADR-037 filter-exec: throwing item getter propagates instead of false identity classification', () => {
  const { pass } = makeHarness();
  const item = makeItem('blur(4px)');
  Object.defineProperty(item, 'filterState', {
    get() {
      throw new Error('poisoned filterState getter');
    },
  });
  let caught = null;
  try {
    pass.apply([item], { viewport: VIEWPORT });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'poisoned getter must throw rather than silently skip item');
  assertTypedFilterError(caught);
  assert.match(String(caught.cause && caught.cause.message), /poisoned filterState getter/);
  pass.dispose();
});

test('ADR-037 filter-exec r2: backdropBlur poison getter never becomes identity pass-through (reviewer repro)', () => {
  const makeReviewerItem = () => {
    const item = {
      kind: 9,
      role: 'filter',
      itemIndex: 0,
      bounds: [10, 10, 50, 50],
      rect: [10, 10, 50, 50],
      opacity: 1,
      matrix: [1, 0, 0, 1, 0, 0],
      color: [1, 1, 1, 1],
      radius: 0,
    };
    Object.defineProperty(item, 'backdropBlur', {
      get() {
        throw new Error('POISON backdropBlur getter');
      },
    });
    return item;
  };

  assert.throws(
    () => computeElementFilterRegion(makeReviewerItem(), { viewport: [0, 0, 320, 240] }),
    (err) => {
      assertTypedFilterError(err, err.cause);
      assert.equal(err.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
      assert.ok(err.cause instanceof Error);
      assert.equal(err.cause.message, 'POISON backdropBlur getter');
      return true;
    },
  );

  const { env, pass } = makeHarness();
  let applyErr = null;
  let applyRes = null;
  try {
    applyRes = pass.apply([makeReviewerItem()], { viewport: VIEWPORT });
  } catch (err) {
    applyErr = err;
  }
  assert.equal(applyRes, null, 'apply must NOT return an ok:true identity result');
  assert.ok(applyErr, 'apply must throw on poisoned backdropBlur getter');
  assertTypedFilterError(applyErr);
  assert.ok(applyErr.cause instanceof Error);
  assert.equal(applyErr.cause.message, 'POISON backdropBlur getter', 'original cause preserved on err.cause');
  assert.equal(pass.getStats().identityApplied, 0, 'no identity fast-path execution happened');
  pass.dispose();
});

test('ADR-037 filter-exec r2: source === null mirror branch gates on guardedIdentityFilterPlan result and fails closed on getter faults', () => {
  const mirror = {
    kind: 9,
    role: 'filter',
    itemIndex: 0,
    nodeId: 81,
    bounds: [20, 20, 60, 40],
    rect: [20, 20, 60, 40],
    opacity: 1,
    needsOffscreenPass: true,
  };
  const region = computeElementFilterRegion(mirror, { viewport: [0, 0, 320, 240] });
  assert.equal(region.identityFilter, false, 'helper false verdict (needsOffscreenPass) must not be discarded via comma');

  const { env, pool, pass } = makeHarness();
  const res = pass.apply([mirror], { viewport: VIEWPORT });
  assert.equal(res.ok, true);
  assert.equal(res.identityCount, 0, 'item is NOT forced onto identity fast path');
  assert.equal(res.items[0].identity, false);
  assert.equal(res.items[0].identityFilter, false);
  assert.equal(res.items[0].result.identity, undefined);
  assert.ok(env.state.drawHistory.length > 0, 'real offscreen filter draw path executed');
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();

  const poisoned = { ...mirror };
  const injected = new Error('POISON textureRef getter on source-null mirror');
  Object.defineProperty(poisoned, 'textureRef', {
    get() {
      throw injected;
    },
  });
  assert.throws(
    () => computeElementFilterRegion(poisoned, { viewport: [0, 0, 320, 240] }),
    (err) => {
      assertTypedFilterError(err, injected);
      return true;
    },
  );

  const h2 = makeHarness();
  assert.throws(
    () => h2.pass.apply([poisoned], { viewport: VIEWPORT }),
    (err) => {
      assertTypedFilterError(err, injected);
      return true;
    },
  );
  assert.equal(h2.pass.getStats().identityApplied, 0);
  h2.pass.dispose();
});
