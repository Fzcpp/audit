import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  createCompositePipeline,
  COMPOSITE_PIPELINE_PHASES,
} from '../../src/air-composite/composite-pipeline.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M587 perf-opt regression coverage for the composite-pipeline hot path:
// cached static key tables, hoisted viewport validation, single-pass segment
// mapping and fixed-arity GL helpers must keep per-frame pass order, GL targets,
// uniforms and blur inputs identical to the cold single-frame path, while each
// call still returns its own mutable result shells.

const PIPELINE_SOURCE = fileURLToPath(new URL('../../src/air-composite/composite-pipeline.mjs', import.meta.url));
const VIEWPORT = Object.freeze({ width: 400, height: 300, dpr: 1 });
const HOT_METHOD_RE = /^(bindFramebuffer|viewport|scissor|useProgram|enable|disable|activeTexture|bindTexture|bindVertexArray|blendFunc|blendEquation|uniform\d+|uniformMatrix|drawArrays|drawElements|clear(Color|Stencil|Depth)?$)/;

function makeBackdropItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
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

function normalizeArg(value) {
  if (value === null || value === undefined) return null;
  const type = typeof value;
  if (type === 'number' || type === 'string' || type === 'boolean') return value;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value);
  if (type === 'object') {
    if (typeof value.name === 'string') return `@${value.name}`;
    if (typeof value.__mockKind === 'string') return `#${value.__mockKind}`;
    return '#object';
  }
  return type;
}

function hotOps(calls) {
  const ops = [];
  for (const call of calls) {
    if (!HOT_METHOD_RE.test(call.method)) continue;
    ops.push([call.method, call.args.map(normalizeArg)]);
  }
  return ops;
}

function makeFrameCtx() {
  return {
    viewport: { ...VIEWPORT },
    plan: {
      viewport: { ...VIEWPORT },
      items: [
        makeBoxItem({ nodeId: 20 }),
        makeBackdropItem({ nodeId: 11, bounds: [40, 50, 80, 60], rect: [40, 50, 80, 60], blur: 4 }),
        makeBoxItem({ nodeId: 21, rect: [20, 20, 10, 10] }),
        makeBackdropItem({ nodeId: 12, bounds: [150, 30, 60, 40], rect: [150, 30, 60, 40], blur: 3 }),
      ],
    },
    packed: { floatCount: 0 },
    timestamp: 100,
  };
}

function makeHarness() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const events = [];
  const blurCalls = [];
  const blurSpy = (opts) => {
    const region = opts.region && typeof opts.region.slice === 'function'
      ? Array.from(opts.region)
      : opts.region;
    blurCalls.push({
      nodeId: opts.item && opts.item.nodeId !== undefined ? opts.item.nodeId : null,
      blurPx: opts.blurPx,
      region,
    });
    return { passCount: 2, drawCalls: 2, blurPx: opts.blurPx, region };
  };
  const record = (label) => () => { events.push(label); };
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    blur: blurSpy,
    layers: [
      { name: 'pre', phase: 'before-blur', order: 1, run: record('before-blur:pre') },
      { name: 'post', phase: 'after-blur', order: 1, run: record('after-blur:post') },
      { name: 'shot', phase: 'present', order: 0, run: record('present:shot') },
    ],
  });
  const frame = () => {
    env.calls.length = 0;
    blurCalls.length = 0;
    events.length = 0;
    const res = pipeline.composite(makeFrameCtx());
    return {
      res,
      ops: hotOps(env.calls),
      blur: blurCalls.map((entry) => ({
        nodeId: entry.nodeId,
        blurPx: entry.blurPx,
        region: Array.isArray(entry.region) ? entry.region.slice() : entry.region,
      })),
      events: events.slice(),
    };
  };
  return { env, pool, pipeline, frame };
}

test('M587 steady state: 100 frames emit the same hot GL/uniform/blur op sequence as the cold frame', () => {
  const cold = makeHarness();
  const coldFirst = cold.frame();
  assert.equal(coldFirst.res.ok, true, JSON.stringify(coldFirst.res.error || coldFirst.res.code || ''));
  assert.equal(coldFirst.res.appliedCount, 2);
  assert.deepEqual(coldFirst.events, ['before-blur:pre', 'after-blur:post', 'present:shot']);
  assert.deepEqual(coldFirst.blur.map((b) => b.nodeId), [11, 12]);
  assert.ok(coldFirst.ops.length > 0, 'cold frame emitted hot GL ops');
  // The only cold-frame-only work is the one-time GL-state tracker seed prefix
  // (two activeTexture(TEXTURE0) calls) issued by the shared tracker on the very
  // first snapshot of a context; everything after it is the steady-state sequence.
  const coldSteady = cold.frame();
  assert.equal(coldSteady.res.ok, true, JSON.stringify(coldSteady.res.error || coldSteady.res.code || ''));
  let seedPrefix = 0;
  while (seedPrefix < coldFirst.ops.length
    && coldFirst.ops[seedPrefix][0] === 'activeTexture'
    && coldFirst.ops[seedPrefix][1].length === 1
    && coldFirst.ops[seedPrefix][1][0] === 33984) {
    seedPrefix += 1;
  }
  assert.equal(seedPrefix, 2, 'cold frame adds exactly the tracker seed activeTexture prefix');
  assert.deepEqual(coldFirst.ops.slice(seedPrefix), coldSteady.ops);
  assert.deepEqual(coldSteady.blur, coldFirst.blur);
  assert.deepEqual(coldSteady.events, coldFirst.events);

  const steady = makeHarness();
  const warm = steady.frame();
  assert.equal(warm.res.ok, true, JSON.stringify(warm.res.error || warm.res.code || ''));
  assert.equal(warm.res.appliedCount, 2);
  assert.deepEqual(warm.ops.slice(seedPrefix), coldSteady.ops);

  let liveReads = 0;
  const gl = steady.env.gl;
  const origGetParameter = gl.getParameter;
  const origIsEnabled = gl.isEnabled;
  gl.getParameter = function countedGetParameter(...args) {
    liveReads += 1;
    return origGetParameter.apply(this, args);
  };
  gl.isEnabled = function countedIsEnabled(...args) {
    liveReads += 1;
    return origIsEnabled.apply(this, args);
  };

  let baselineOps = null;
  let baselineBlur = null;
  for (let i = 0; i < 100; i += 1) {
    const frame = steady.frame();
    assert.equal(frame.res.ok, true, `frame ${i}: ${JSON.stringify(frame.res.error || frame.res.code || '')}`);
    assert.equal(frame.res.appliedCount, 2, `frame ${i} applied both backdrop items`);
    assert.equal(frame.res.noop, false);
    assert.deepEqual(frame.events, coldFirst.events);
    assert.deepEqual(frame.blur, coldFirst.blur);
    assert.deepEqual(frame.ops, coldSteady.ops);
    if (baselineOps === null) {
      baselineOps = frame.ops;
      baselineBlur = frame.blur;
    } else {
      assert.deepEqual(frame.ops, baselineOps);
      assert.deepEqual(frame.blur, baselineBlur);
    }
    assert.equal(steady.pool.getStats().inUse, 0, 'all pooled FBOs released every frame');
  }
  assert.equal(liveReads, 0, 'steady frames never poll getParameter/isEnabled');
  assert.deepEqual(steady.env.errors, []);
  assert.equal(steady.pipeline.getStats().backdropRuns, 101);
  assert.equal(steady.pipeline.getStats().failures, 0);
});

test('M587 result isolation: consecutive frames are deepEqual and never share mutable result state', () => {
  const harness = makeHarness();
  harness.frame();
  const first = harness.frame();
  const second = harness.frame();
  assert.deepEqual(first.ops, second.ops);
  assert.deepEqual(first.blur, second.blur);
  const project = (res) => ({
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
    snapshotSources: [...res.snapshotSources],
    phaseOrder: [...res.phaseOrder],
    layers: res.layers.map((layer) => ({ ...layer })),
    viewport: { ...res.viewport },
    timestamp: res.timestamp,
  });
  assert.deepEqual(project(first.res), project(second.res));
  assert.notEqual(first.res, second.res);
  assert.notEqual(first.res.layers, second.res.layers);
  assert.notEqual(first.res.phaseOrder, second.res.phaseOrder);
  assert.notEqual(first.res.snapshotSources, second.res.snapshotSources);
  assert.deepEqual(first.res.phaseOrder, [...COMPOSITE_PIPELINE_PHASES]);
  assert.ok(Object.isFrozen(COMPOSITE_PIPELINE_PHASES));

  first.res.layers.push({ name: 'mutated', phase: 'after-blur', order: 0, index: 99, result: null });
  first.res.phaseOrder.push('mutated');
  first.res.snapshotSources.push('mutated');
  const third = harness.frame();
  assert.deepEqual(third.res.layers.map((layer) => layer.name), ['pre', 'post', 'shot']);
  assert.deepEqual(third.res.phaseOrder, ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
  assert.ok(!third.res.snapshotSources.includes('mutated'));
  assert.deepEqual(project(third.res), project(second.res));
  assert.equal(harness.pool.getStats().inUse, 0);
  assert.deepEqual(harness.env.errors, []);
});

test('M587 no-op path: repeated empty frames return fresh deepEqual result shells with zero GL calls', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pipeline = createCompositePipeline({ gl: env.gl });
  const callsBefore = env.calls.length;
  const emptyCtx = () => ({ viewport: { ...VIEWPORT }, plan: { items: [makeBoxItem({ nodeId: 31 })] }, packed: { floatCount: 0 }, timestamp: 5 });
  const a = pipeline.composite(emptyCtx());
  const b = pipeline.composite(emptyCtx());
  assert.equal(a.ok, true);
  assert.equal(a.noop, true);
  assert.equal(env.calls.length, callsBefore, 'empty frames issue zero GL calls');
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.notEqual(a.layers, b.layers);
  assert.notEqual(a.layerResults, b.layerResults);
  assert.notEqual(a.phaseOrder, b.phaseOrder);
  assert.notEqual(a.snapshotSources, b.snapshotSources);
  assert.deepEqual(a.phaseOrder, ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
  assert.equal(pipeline.getStats().noopRuns, 2);
  assert.equal(pipeline.getStats().backdropRuns, 0);
});

test('M587 source hygiene: zero node: imports, no TextEncoder/TextDecoder, pure LF', () => {
  const text = readFileSync(PIPELINE_SOURCE, 'utf8');
  assert.ok(!text.includes('\r'), 'source must be pure LF');
  assert.ok(!/from\s+['"]node:/.test(text), 'no node: imports');
  assert.ok(!/require\(\s*['"]node:/.test(text), 'no node: requires');
  assert.ok(!/TextEncoder/.test(text), 'no TextEncoder');
  assert.ok(!/TextDecoder/.test(text), 'no TextDecoder');
});
