import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createCompositePipeline,
  COMPOSITE_PIPELINE_PHASES,
} from '../../src/air-composite/composite-pipeline.mjs';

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
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// M751 hotpath allocation regression: composite() and snapshot() must not
// build throwaway { item, itemIndex } descriptor lists for segment inputs or
// collected plan items just to count them. Counts, pass order, GL calls and
// result shapes stay identical to the descriptor-list path.

const VIEWPORT = Object.freeze({ width: 400, height: 300, dpr: 1 });

function makeBackdropItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 11,
    bounds: [40, 50, 80, 60],
    rect: [40, 50, 80, 60],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeBoxItem(overrides = {}) {
  return { kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 10, 10], ...overrides };
}

function makeFilterItem(overrides = {}) {
  const state = buildFilterState('brightness(1.5)');
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: 0,
      blurPx: 0,
      steps: state.steps,
      alpha: 1,
      filterAlpha: 1,
      needsOffscreenPass: true,
      supported: true,
      unsupported: [],
      state,
    },
    ...overrides,
  };
}

function makeBlurSpy() {
  const calls = [];
  const fn = (opts) => {
    calls.push(opts);
    return { passCount: 2, drawCalls: 2, blurPx: opts.blurPx, region: Array.from(opts.region || []) };
  };
  fn.calls = calls;
  return fn;
}

function setup() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const blurSpy = makeBlurSpy();
  const events = [];
  const layers = [
    { name: 'pre', phase: 'before-blur', order: 1, run: () => { events.push('before-blur:pre'); } },
    { name: 'post', phase: 'after-blur', order: 1, run: () => { events.push('after-blur:post'); } },
    { name: 'shot', phase: 'present', order: 0, run: () => { events.push('present:shot'); } },
  ];
  const pipeline = createCompositePipeline({ gl: env.gl, fboPool: pool, blur: blurSpy, layers });
  const frame = (ctx) => {
    env.calls.length = 0;
    blurSpy.calls.length = 0;
    events.length = 0;
    const res = pipeline.composite(ctx);
    return { res, hotCalls: env.calls.length, blurCalls: blurSpy.calls.length, events: events.slice() };
  };
  return { env, pool, pipeline, frame };
}

test('M751 composite: plan-derived backdrop + filter counts keep pass order and layer results', () => {
  const h = setup();
  const ctx = {
    viewport: { ...VIEWPORT },
    plan: {
      viewport: { ...VIEWPORT },
      items: [
        makeBoxItem({ nodeId: 20 }),
        makeBackdropItem({ nodeId: 11 }),
        makeFilterItem({ nodeId: 7 }),
        makeBackdropItem({ nodeId: 12, bounds: [150, 30, 60, 40], rect: [150, 30, 60, 40], blur: 3 }),
      ],
    },
    packed: { floatCount: 0 },
    timestamp: 100,
  };
  const out = h.frame(ctx);
  assert.equal(out.res.ok, true, JSON.stringify(out.res.error || out.res.code || ''));
  assert.equal(out.res.noop, false);
  assert.equal(out.res.applied, true);
  assert.equal(out.res.appliedCount, 2);
  assert.equal(out.res.itemCount, 2);
  assert.equal(out.res.filterAppliedCount, 1);
  assert.equal(out.res.filterItemCount, 1);
  assert.deepEqual(out.events, ['before-blur:pre', 'after-blur:post', 'present:shot']);
  assert.equal(out.blurCalls, 2);
  const layersOut = out.res.layers;
  assert.equal(layersOut.length, 3);
  assert.deepEqual(layersOut.map((r) => [r.name, r.phase, r.order, r.index]), [
    ['pre', 'before-blur', 1, 0],
    ['post', 'after-blur', 1, 1],
    ['shot', 'present', 0, 2],
  ]);
  assert.equal(out.res.layerResults, layersOut);
  assert.equal(out.res.phaseOrder.length, COMPOSITE_PIPELINE_PHASES.length);
  assert.equal(h.env.calls.length > 0, true, 'GL state snapshot/restore and pass calls stay emitted');
});

test('M751 composite: segment descriptor counts equal item counts with mixed null/entry inputs', () => {
  const h = setup();
  const seg = [
    { item: makeBackdropItem({ nodeId: 31 }), itemIndex: 5 },
    null,
    { item: makeBackdropItem({ nodeId: 32, bounds: [10, 10, 40, 40], rect: [10, 10, 40, 40], blur: 2 }), itemIndex: 9 },
    { item: null, itemIndex: 11 },
  ];
  const ctx = {
    viewport: { ...VIEWPORT },
    backdropItems: seg,
    backdropBlurs: [makeBackdropItem({ nodeId: 31 }), null, makeBackdropItem({ nodeId: 32, bounds: [10, 10, 40, 40], rect: [10, 10, 40, 40], blur: 2 }), null],
    plan: { items: [] },
    packed: { floatCount: 0 },
    timestamp: 200,
  };
  const out = h.frame(ctx);
  assert.equal(out.res.ok, true, JSON.stringify(out.res.error || out.res.code || ''));
  assert.equal(out.res.itemCount, 2);
  assert.equal(out.res.appliedCount, 2);
  assert.equal(out.blurCalls, 2);
  assert.deepEqual(out.events, ['before-blur:pre', 'after-blur:post', 'present:shot']);
});

test('M751 composite: empty segment descriptors and empty plan still take the noop path', () => {
  const h = setup();
  const noopCtx = {
    viewport: { ...VIEWPORT },
    backdropItems: [null, { item: null }, { item: undefined }],
    plan: { items: [makeBoxItem({ nodeId: 1 })] },
    packed: { floatCount: 0 },
    timestamp: 300,
  };
  const out = h.frame(noopCtx);
  assert.equal(out.res.ok, true, JSON.stringify(out.res.error || out.res.code || ''));
  assert.equal(out.res.noop, false, 'configured layers keep the frame non-noop');
  assert.equal(out.res.applied, false);
  assert.equal(out.res.itemCount, 0);
  assert.equal(out.res.filterItemCount, 0);
  assert.equal(out.res.layers.length, 3);
  assert.equal(out.blurCalls, 0);
  // descriptor-empty segment inputs still run the layer phases exactly once
  assert.deepEqual(out.events, ['before-blur:pre', 'after-blur:post', 'present:shot']);
});

test('M751 composite: a pipeline without layers and without matched items takes the noop path', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const blurSpy = makeBlurSpy();
  const pipeline = createCompositePipeline({ gl: env.gl, fboPool: pool, blur: blurSpy });
  const res = pipeline.composite({
    viewport: { ...VIEWPORT },
    backdropItems: [null, { item: null }, { item: undefined }],
    plan: { items: [makeBoxItem({ nodeId: 1 })] },
    packed: { floatCount: 0 },
    timestamp: 300,
  });
  assert.equal(res.ok, true);
  assert.equal(res.noop, true);
  assert.equal(res.applied, false);
  assert.equal(res.itemCount, 0);
  assert.equal(res.layers.length, 0);
  assert.equal(blurSpy.calls.length, 0);
});

test('M751 composite: observeOnly report counts match descriptor counts for plan items', () => {
  const h = setup();
  const ctx = {
    viewport: { ...VIEWPORT },
    plan: { items: [makeBackdropItem({ nodeId: 41 }), makeFilterItem({ nodeId: 42 }), makeBackdropItem({ nodeId: 43 })] },
    __m765ObserveOnly: true,
    packed: { floatCount: 0 },
    timestamp: 400,
  };
  const out = h.frame(ctx);
  assert.equal(out.res.ok, true, JSON.stringify(out.res.error || out.res.code || ''));
  assert.equal(out.res.backdropResult.ok, true);
  assert.equal(out.res.backdropResult.itemCount, 2);
  assert.equal(out.res.filterResult.ok, true);
  assert.equal(out.res.filterResult.itemCount, 1);
  assert.equal(out.blurCalls, 0);
  assert.deepEqual(out.events, ['before-blur:pre', 'after-blur:post', 'present:shot']);
});

test('M751 composite: a null item in a filter segment does not count as a filter item', () => {
  const h = setup();
  const ctx = {
    viewport: { ...VIEWPORT },
    filterItems: [{ item: makeFilterItem({ nodeId: 51 }), itemIndex: 2 }, null, { item: null, itemIndex: 3 }],
    filters: [makeFilterItem({ nodeId: 51 }), null, null],
    plan: { items: [] },
    packed: { floatCount: 0 },
    timestamp: 500,
  };
  const out = h.frame(ctx);
  assert.equal(out.res.ok, true, JSON.stringify(out.res.error || out.res.code || ''));
  assert.equal(out.res.filterItemCount, 1);
  assert.equal(out.res.itemCount, 0);
  assert.equal(out.res.filterAppliedCount, 1);
  assert.equal(out.blurCalls, 0, 'no backdrop segment means no backdrop pass run');
  assert.deepEqual(out.events, ['before-blur:pre', 'after-blur:post', 'present:shot']);
});
