import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';

const valueCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: valueCoreExports, memory: valueCoreExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// M942 parity: the cut composite-pipeline per-frame segment/group traversal
// (single-pass counting, no per-call backdropBlurs/filters mirror arrays, no
// seed/sort copies, index loops) must return the exact same results and emit
// the exact same GL call sequence as the baseline module from
// `audit-tower-base`. When git is unavailable the pinned expectations below
// still exercise the same contracts.

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE_REL = 'src/air-composite/composite-pipeline.mjs';
const PIPELINE_DIR = fileURLToPath(new URL('../../src/air-composite/', import.meta.url));
const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

async function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', `ad4b7c3fc4f5b3937da85dbcd3581ab0367db982:${SOURCE_REL}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  if (!source || !source.includes('export function createCompositePipeline(')) return null;
  const rebased = source.replace(/from '(\.[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(PIPELINE_DIR, rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'm942-pipeline-baseline-'));
  const file = path.join(dir, 'composite-pipeline-baseline.mjs');
  writeFileSync(file, rebased, 'utf8');
  try {
    const mod = await import(pathToFileURL(file).href);
    return { mod, dir };
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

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
  return { kind: RENDER_KIND.BOX, role: 'background', nodeId: 20, rect: [0, 0, 10, 10], ...overrides };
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

function makeMixedItems() {
  return [
    makeBoxItem({ nodeId: 20 }),
    makeBackdropItem({ nodeId: 11, bounds: [40, 50, 80, 60], rect: [40, 50, 80, 60], blur: 4 }),
    makeFilterItem({ nodeId: 7 }),
    makeBoxItem({ nodeId: 21, rect: [20, 20, 10, 10] }),
    makeBackdropItem({ nodeId: 12, bounds: [150, 30, 60, 40], rect: [150, 30, 60, 40], blur: 3 }),
    makeBackdropItem({ nodeId: 13, bounds: [300, 100, 50, 50], rect: [300, 100, 50, 50], blur: 2 }),
  ];
}

function normalizeArg(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value);
  if (typeof value === 'object') {
    if (typeof value.__mockKind === 'string') return `#${value.__mockKind}:${value.id}`;
    if (typeof value.name === 'string') return `@${value.name}`;
    return '#object';
  }
  return typeof value;
}

function callLog(env) {
  return env.calls.map((call) => [call.method, call.args.map(normalizeArg)]);
}

function makeEnv(mod, options = {}) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const events = [];
  const blurCalls = [];
  const blurSpy = (opts) => {
    blurCalls.push({
      nodeId: opts.item && opts.item.nodeId !== undefined ? opts.item.nodeId : null,
      blurPx: opts.blurPx,
      region: Array.from(opts.region || []),
    });
    return { passCount: 2, drawCalls: 2, blurPx: opts.blurPx, region: Array.from(opts.region || []) };
  };
  const layers = options.layers === undefined ? [
    { name: 'pre', phase: 'before-blur', order: 2, run: (c) => { events.push(`before-blur:pre:${c.phase}`); return 'pre'; } },
    { name: 'pre0', phase: 'before-blur', order: 1, run: () => { events.push('before-blur:pre0'); } },
    { name: 'post', phase: 'after-blur', order: 0, run: () => { events.push('after-blur:post'); } },
    { name: 'shot', phase: 'present', order: 0, run: () => { events.push('present:shot'); } },
  ] : options.layers;
  const pipeline = mod.createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    blur: blurSpy,
    layers,
    ...(options.pipelineOptions || {}),
  });
  return { env, pool, pipeline, events, blurCalls, blurSpy };
}

function snapshotResult(res) {
  if (!res || typeof res !== 'object') return res;
  const out = {};
  for (const key of Object.keys(res)) {
    if (key === 'present' || key === 'release' || key === 'error' || key === 'errors') continue;
    const value = res[key];
    if (typeof value === 'function') continue;
    out[key] = value;
  }
  if (Array.isArray(res.errors)) out.errorSummaries = res.errors.map((e) => ({ name: e.name, code: e.code, message: e.message, details: e.details }));
  return out;
}

function normalizeBackdropResult(br) {
  if (!br || typeof br !== 'object') return br;
  const copy = {};
  for (const key of Object.keys(br)) {
    if (key === 'error' || key === 'errors' || key === 'items' || key === 'results') continue;
    copy[key] = br[key];
  }
  copy.errorSummaries = Array.isArray(br.errors) ? br.errors.map((e) => e.code) : undefined;
  copy.itemNodes = Array.isArray(br.items) ? br.items.map((it) => (it && it.item ? it.item.nodeId : null)) : undefined;
  return copy;
}

function summarizeCompositeRun(run) {
  const { res, calls, events, blurCalls, pool } = run;
  const out = {
    ok: res.ok,
    applied: res.applied,
    noop: res.noop,
    appliedCount: res.appliedCount,
    skippedCount: res.skippedCount,
    itemCount: res.itemCount,
    filterAppliedCount: res.filterAppliedCount,
    filterSkippedCount: res.filterSkippedCount,
    filterItemCount: res.filterItemCount,
    liveCanvas: res.liveCanvas,
    liveCanvasItems: res.liveCanvasItems,
    flushedSnapshots: res.flushedSnapshots,
    snapshotSources: res.snapshotSources,
    layers: res.layers,
    phaseOrder: res.phaseOrder,
    viewport: res.viewport,
    timestamp: res.timestamp,
    backdrop: normalizeBackdropResult(res.backdropResult),
    filter: normalizeBackdropResult(res.filterResult),
    code: res.code,
    stage: res.stage,
    message: res.message,
    events,
    blurCalls,
    calls,
    poolInUse: pool.getStats().inUse,
  };
  return out;
}

function runComposite(pipeline, env, events, blurCalls, pool, ctx) {
  env.calls.length = 0;
  events.length = 0;
  blurCalls.length = 0;
  const res = pipeline.composite(ctx);
  return summarizeCompositeRun({ res, calls: callLog(env), events: events.slice(), blurCalls: blurCalls.slice(), pool });
}

async function assertCompositeParity(buildCtx, label, options = {}) {
  const baseline = await loadBaseline();
  const cur = makeEnv({ createCompositePipeline }, options);
  const curRun = runComposite(cur.pipeline, cur.env, cur.events, cur.blurCalls, cur.pool, buildCtx());
  if (baseline !== null) {
    const base = makeEnv(baseline.mod, options);
    const baseRun = runComposite(base.pipeline, base.env, base.events, base.blurCalls, base.pool, buildCtx());
    assert.deepEqual(curRun, baseRun, `${label}: current matches baseline (result + GL call log)`);
  }
  return curRun;
}

test('M942 composite: plan-derived mixed backdrop/filter/box items match baseline GL calls and results', async () => {
  const run = await assertCompositeParity(() => ({
    viewport: { ...VIEWPORT },
    plan: { viewport: { ...VIEWPORT }, items: makeMixedItems() },
    packed: { floatCount: 0 },
    timestamp: 100,
  }), 'plan mixed');
  assert.equal(run.ok, true, run.message || '');
  assert.equal(run.appliedCount, 3);
  assert.equal(run.filterAppliedCount, 1);
  assert.equal(run.itemCount, 3);
  assert.equal(run.filterItemCount, 1);
  assert.deepEqual(run.events, ['before-blur:pre0', 'before-blur:pre:before-blur', 'after-blur:post', 'present:shot']);
  assert.deepEqual(run.blurCalls.map((b) => b.nodeId), [11, 12, 13]);
  assert.ok(run.calls.length > 0);
  assert.equal(run.poolInUse, 0);
});

test('M942 composite: explicit segment arrays (wrapped entries + nulls + bare mirrors) match baseline', async () => {
  const run = await assertCompositeParity(() => {
    const b1 = makeBackdropItem({ nodeId: 31 });
    const b2 = makeBackdropItem({ nodeId: 32, bounds: [10, 10, 40, 40], rect: [10, 10, 40, 40], blur: 2 });
    return {
      viewport: { ...VIEWPORT },
      backdropItems: [{ item: b1, itemIndex: 5 }, null, { item: b2, itemIndex: 9 }, { item: null, itemIndex: 11 }],
      backdropBlurs: [b1, null, b2, null],
      filterItems: [{ item: makeFilterItem({ nodeId: 71 }), itemIndex: 2 }, null, makeFilterItem({ nodeId: 72, bounds: [0, 0, 20, 20], rect: [0, 0, 20, 20] })],
      plan: { items: [] },
      packed: { floatCount: 0 },
      timestamp: 200,
    };
  }, 'segment arrays');
  assert.equal(run.ok, true, run.message || '');
  assert.equal(run.itemCount, 2);
  assert.equal(run.filterItemCount, 2);
  assert.equal(run.appliedCount, 2);
  assert.equal(run.filterAppliedCount, 2);
  assert.deepEqual(run.blurCalls.map((b) => b.nodeId), [31, 32]);
});

test('M942 composite: noop paths (empty plan / empty segments) match baseline with zero GL work', async () => {
  const emptyPlan = await assertCompositeParity(() => ({
    viewport: { ...VIEWPORT },
    plan: { items: [makeBoxItem({ nodeId: 1 })] },
    packed: {},
    timestamp: 300,
  }), 'empty plan', { layers: [] });
  assert.equal(emptyPlan.noop, true);
  assert.equal(emptyPlan.calls.length, 0);

  const emptySeg = await assertCompositeParity(() => ({
    viewport: { ...VIEWPORT },
    backdropItems: [null, { item: null }, { item: undefined }],
    plan: { items: [makeBoxItem({ nodeId: 1 })] },
    packed: {},
    timestamp: 310,
  }), 'empty segments', { layers: [] });
  assert.equal(emptySeg.noop, true);
  assert.equal(emptySeg.calls.length, 0);
});

test('M942 composite: no-layer path and failure path match baseline', async () => {
  const noLayerRun = await assertCompositeParity(() => ({
    viewport: { ...VIEWPORT },
    plan: { items: makeMixedItems() },
    packed: {},
    timestamp: 400,
  }), 'no layers', { layers: [] });
  assert.equal(noLayerRun.ok, true);

  const failureCtx = {
    viewport: { ...VIEWPORT },
    backdropItems: [{ item: { kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', nodeId: 40, blur: 5 }, itemIndex: 0 }],
    plan: { items: [] },
    packed: {},
    timestamp: 410,
  };
  const cur = makeEnv({ createCompositePipeline }, { pipelineOptions: { throwOnError: true } });
  let thrown = null;
  try {
    cur.pipeline.composite(failureCtx);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'backdrop failure throws fail-closed instead of returning ok:false');
  assert.equal(thrown.code, 'ERR_AIR_COMPOSITE_PIPELINE_BACKDROP_BLUR_FAILED');
  assert.ok(thrown.cause, 'backdrop failure preserves cause');
  assert.equal(cur.pool.getStats().inUse, 0, 'failed composite releases pooled FBOs');
  assert.throws(
    () => cur.pipeline.composite(failureCtx, { throwOnError: false }),
    (err) => err.code === 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS',
  );
  assert.equal(cur.pool.getStats().inUse, 0, 'rejected throwOnError:false leaks zero pool handles');
});

test('M942 snapshot + present segment flow matches baseline (GL logs, scalar results, blur calls)', async () => {
  const baseline = await loadBaseline();
  const build = () => {
    const itemA = makeBackdropItem({ nodeId: 51, bounds: [20, 20, 100, 80], rect: [20, 20, 100, 80] });
    const itemB = makeBackdropItem({ nodeId: 52, bounds: [200, 40, 60, 60], rect: [200, 40, 60, 60], blur: 2 });
    const filter = makeFilterItem({ nodeId: 53, bounds: [300, 300, 40, 40], rect: [300, 300, 40, 40] });
    const b1 = makeBackdropItem({ nodeId: 54, bounds: [10, 10, 30, 30], rect: [10, 10, 30, 30], blur: 1 });
    return {
      snapshotCtx: {
        viewport: { ...VIEWPORT },
        plan: { viewport: { ...VIEWPORT }, items: [makeBoxItem({ nodeId: 1 }), itemA, itemB] },
        packed: { floatCount: 0 },
        timestamp: 500,
        phase: 'pre-draw-snapshot',
        segmentIndex: 0,
        backdropHover: 'pre-draw',
        backdropItems: [{ item: itemA, itemIndex: 1 }, { item: itemB, itemIndex: 2 }],
        backdropBlurs: [itemA, itemB],
        narrowSnapshot: true,
      },
      presentCtx: {
        viewport: { ...VIEWPORT },
        plan: { viewport: { ...VIEWPORT }, items: [makeBoxItem({ nodeId: 1 }), itemA, itemB] },
        packed: { floatCount: 0 },
        timestamp: 500,
        phase: 'pre-draw-snapshot',
        segmentIndex: 0,
        backdropHover: 'pre-draw',
        backdropItems: [{ item: itemA, itemIndex: 1 }, { item: itemB, itemIndex: 2 }],
        backdropBlurs: [itemA, itemB],
        filterItems: [{ item: filter, itemIndex: 5 }, null, { item: b1, itemIndex: 7 }],
        filters: [filter, null, b1],
      },
    };
  };
  const execute = (mod) => {
    const h = makeEnv(mod, { layers: [], pipelineOptions: { blur: undefined } });
    const pipeline = h.pipeline;
    const { snapshotCtx, presentCtx } = build();
    h.env.calls.length = 0;
    const snap = pipeline.snapshot(snapshotCtx);
    assert.ok(snap && typeof snap === 'object', 'snapshot returned a handle');
    const snapLog = callLog(h.env);
    h.env.calls.length = 0;
    const present = snap.present(presentCtx);
    const presentLog = callLog(h.env);
    h.env.calls.length = 0;
    snap.release();
    const releaseLog = callLog(h.env);
    return {
      snap: snapshotResult(snap),
      snapLog,
      present: snapshotResult(present),
      presentBackdrop: normalizeBackdropResult(present && present.backdropResult),
      presentFilter: normalizeBackdropResult(present && present.filterResult),
      presentLog,
      releaseLog,
      poolInUse: h.pool.getStats().inUse,
    };
  };
  const curOut = execute({ createCompositePipeline });
  assert.equal(curOut.snap.ok, true);
  assert.equal(curOut.snap.itemCount, 2);
  assert.equal(curOut.present.ok, true);
  assert.equal(curOut.present.backdropResult && curOut.present.backdropResult.appliedCount, 2);
  assert.equal(curOut.present.filterResult && curOut.present.filterResult.appliedCount, 1);
  assert.equal(curOut.poolInUse, 0);
  if (baseline !== null) {
    const baseOut = execute(baseline.mod);
    assert.deepEqual(curOut, baseOut, 'snapshot/present/release match baseline');
  }
});

test('M942 snapshot plan-derived element-filter segment matches baseline (collectPlanFilterBareItems path)', async () => {
  const baseline = await loadBaseline();
  const execute = (mod) => {
    const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
    const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
    const pipeline = mod.createCompositePipeline({ gl: env.gl, fboPool: pool, layers: [] });
    const filter = makeFilterItem({ nodeId: 61, bounds: [40, 40, 80, 60], rect: [40, 40, 80, 60] });
    const ctx = {
      viewport: { ...VIEWPORT },
      plan: { viewport: { ...VIEWPORT }, items: [makeBoxItem({ nodeId: 1 }), filter, makeBoxItem({ nodeId: 2 })] },
      packed: { floatCount: 0 },
      timestamp: 700,
      phase: 'pre-draw-snapshot',
      segmentIndex: 0,
    };
    env.calls.length = 0;
    const snap = pipeline.snapshot(ctx);
    const snapLog = callLog(env);
    let present = null;
    let presentLog = [];
    if (snap && typeof snap.present === 'function') {
      env.calls.length = 0;
      present = snapshotResult(snap.present(ctx));
      presentLog = callLog(env);
      snap.release();
    }
    return { snap: snapshotResult(snap), snapLog, present, presentLog, poolInUse: pool.getStats().inUse };
  };
  const curOut = execute({ createCompositePipeline });
  assert.equal(curOut.snap.ok, true);
  assert.equal(curOut.snap.filterItemCount, 1);
  assert.equal(curOut.snap.itemCount, 0);
  assert.equal(curOut.present.ok, true);
  assert.equal(curOut.poolInUse, 0);
  if (baseline !== null) {
    assert.deepEqual(curOut, execute(baseline.mod), 'plan-derived filter snapshot matches baseline');
  }
});

function makeGroupPlan() {
  const box = (nodeId, rect, role = 'background') => ({ kind: RENDER_KIND.BOX, role, nodeId, rect: rect.slice(), color: [1, 0, 0, 1] });
  const marker = (nodeId, rect, boundary, groupId, mode) => ({
    kind: RENDER_KIND.LAYER_QUAD, role: boundary === 'open' ? 'group-open' : 'group-close', nodeId,
    rect: rect.slice(), groupId, groupBoundary: boundary, blendMode: mode, mixBlendMode: mode, opacity: 1, isolated: true,
  });
  const items = [
    box(1, [0, 0, 800, 600]),
    marker(2, [10, 20, 200, 100], 'open', 0, 'normal'),
    box(3, [20, 30, 50, 40]),
    marker(4, [40, 40, 60, 40], 'open', 1, 'normal'),
    box(5, [50, 50, 20, 20]),
    marker(4, [40, 40, 60, 40], 'close', 1, 'normal'),
    box(6, [100, 60, 30, 30]),
    marker(2, [10, 20, 200, 100], 'close', 0, 'normal'),
    box(7, [400, 400, 20, 20]),
  ];
  const groups = [
    { groupId: 0, nodeId: 2, openItemIndex: 1, closeItemIndex: 7, itemStart: 2, itemEnd: 7, bounds: [10, 20, 200, 100], rect: [10, 20, 200, 100], opacity: 0.8, blendMode: 'normal', mixBlendMode: 'normal', isolated: true },
    { groupId: 1, nodeId: 4, openItemIndex: 3, closeItemIndex: 5, itemStart: 4, itemEnd: 5, bounds: [40, 40, 60, 40], rect: [40, 40, 60, 40], opacity: 0.5, blendMode: 'normal', mixBlendMode: 'normal', isolated: true },
  ];
  return { items, groups, viewport: { ...VIEWPORT } };
}

test('M942 applyGroups: nested group traversal matches baseline results and renderer draw calls', async () => {
  const baseline = await loadBaseline();
  const execute = (mod) => {
    const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
    const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
    const pipeline = mod.createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: { ...VIEWPORT } });
    const plan = makeGroupPlan();
    const packed = packRenderPlan(plan);
    const draws = [];
    const renderer = {
      drawPlan(input, packed, ctx) {
        draws.push({
          itemCount: input.itemCount,
          count: input.count,
          nodeIds: input.items.map((it) => it.nodeId),
          groupId: ctx.groupId,
          offscreenTarget: ctx.offscreenTarget,
          targetDims: [input.packed.byteLength, input.packed.instanceCount],
        });
        return { drawCalls: 1 };
      },
    };
    env.calls.length = 0;
    const res = pipeline.applyGroups({ plan, packed, groups: plan.groups, viewport: { ...VIEWPORT }, renderer, timestamp: 600 });
    return { res, draws, calls: callLog(env), poolInUse: pool.getStats().inUse };
  };
  const curOut = execute({ createCompositePipeline });
  assert.equal(curOut.res.ok, true);
  assert.equal(curOut.res.appliedCount, 2);
  assert.deepEqual(curOut.res.groups.map((g) => [g.nodeId, g.itemStart, g.itemEnd]), [[4, 4, 5], [2, 2, 7]]);
  assert.equal(curOut.poolInUse, 0);
  if (baseline !== null) {
    const baseOut = execute(baseline.mod);
    assert.deepEqual(curOut, baseOut, 'applyGroups output, draws and GL calls match baseline');
  }
});

test('M942 applyGroups: invalid group descriptors and noop path match baseline', async () => {
  const baseline = await loadBaseline();
  const executeInvalid = (mod) => {
    const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32 });
    const pipeline = mod.createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: { ...VIEWPORT } });
    const plan = {
      items: [makeBoxItem({ nodeId: 1 })],
      groups: [
        { groupId: 0, nodeId: 2, itemStart: 0, itemEnd: 1, bounds: [0, 0, 10, 10], blendMode: 'bogus-blend', opacity: 1 },
        { groupId: 1, nodeId: 3, itemStart: 5, itemEnd: 9, bounds: [0, 0, 10, 10], blendMode: 'normal', opacity: Number.NaN },
        { groupId: 2, nodeId: 4, itemStart: 0, itemEnd: 1, bounds: [0, 0, -1, 10], blendMode: 'normal', opacity: 1 },
      ],
    };
    const throws = [];
    for (const groups of [plan.groups, []]) {
      try {
        const res = pipeline.applyGroups({ plan, groups, viewport: { ...VIEWPORT }, renderer: { drawPlan() { return { drawCalls: 1 }; } } });
        throws.push({ ok: res.ok, noop: res.noop, groupCount: res.groupCount, appliedCount: res.appliedCount });
      } catch (err) {
        throws.push({ name: err.name, code: err.code, errors: err.errors.map((e) => [e.index, e.field, e.reason, e.valueSummary]) });
      }
    }
    return throws;
  };
  const curOut = executeInvalid({ createCompositePipeline });
  assert.equal(curOut[0].code, 'RENDER_CONTRACT_INVALID');
  assert.ok(curOut[0].errors.length >= 3, `expected >= 3 group errors, got ${JSON.stringify(curOut[0].errors)}`);
  assert.equal(curOut[1].noop, true);
  if (baseline !== null) {
    assert.deepEqual(curOut, executeInvalid(baseline.mod), 'invalid/noop group handling matches baseline');
  }
});

test('M942 hygiene: optimized pipeline keeps zero node: imports, pure LF and export surface', () => {
  const text = readFileSync(path.join(PIPELINE_DIR, 'composite-pipeline.mjs'), 'utf8');
  assert.ok(!text.includes('\r'), 'source must be pure LF');
  assert.ok(!/from\s+['"]node:/.test(text), 'no node: imports in the runtime module');
  assert.ok(!/require\(\s*['"]node:/.test(text), 'no node: requires');
  assert.ok(!/TextEncoder|TextDecoder/.test(text), 'no TextEncoder/TextDecoder');
  assert.ok(!/\.filter\(/.test(text), 'no per-call .filter() allocations in the pipeline hot path');
  assert.ok(!/mapSegmentItems/.test(text), 'no full segment mirror array helper remains');
});
