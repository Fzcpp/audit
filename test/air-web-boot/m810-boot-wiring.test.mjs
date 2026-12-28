// M810: boot hook snapshot() delegation + webgl2-3d split drain.
//
// Task 1 (M731-1/M735-B1 residual): the boot composite hook exposed only
// `composite()` and never delegated `snapshot()` to the boot-owned
// `bootCompositePipeline`, so air-runtime's `hasCompositeSnapshot()` gate
// stayed false on the web-boot path and the M765 pre-draw segmented
// backdrop path never ran. The hook now delegates `snapshot(ctx, options)`:
// an explicit caller composite with `snapshot()` wins verbatim, otherwise
// the boot-owned default pipeline snapshots segment-scoped backdrop items,
// and segment-less requests return `null` (runtime classic fallback).
//
// Task 2 (M792/M754 residual): webgl2-3d boot used to drain the game frame
// queue before `assembly.renderFrame` and then draw the whole AIR plan —
// the opaque html/body background (instances 0/1, full-screen) painted
// over the game's 3D `#stage` canvas. Boot now extends the canvas2d
// root-prefix split to webgl2-3d: root prefix -> once-per-tick game drain
// at the split point -> suffix, with the per-tick double-drain guard
// intact (a second drawPlan in the same tick never re-runs the game loop)
// and an end-of-tick fallback drain for drawPlan-less renderers.
// Round 2 (P2-1): a game callback that disposes the boot inside the split
// drain must abort the tick — no suffix draw, no endFrame, no shared-GL
// flush/count, `rendered:false`/`reason:'disposed'` (D3), exactly the
// pre-split base semantics now that the callback runs inside drawPlan.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { buildScenePassGraph, collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const BACKDROP_ITEM = { kind: 8, role: 'backdrop-blur' };

function segmentCtx() {
  return {
    plan: { items: [BACKDROP_ITEM] },
    packed: { instanceCount: 1 },
    viewport: { ...VIEWPORT },
    timestamp: 16,
    backdropItems: [{ itemIndex: 0, item: BACKDROP_ITEM }],
    backdropBlurs: [BACKDROP_ITEM],
  };
}

// Build a renderer draw input whose leading items belong to the assembly
// document roots (nodeIds from `collectRootNodeIds`) followed by a UI item.
function makePlan(doc, spec) {
  const rootIds = [...collectRootNodeIds(doc)];
  assert.equal(rootIds.length, 2, 'fixture doc exposes html + body roots');
  const items = spec.map((entry, i) => ({
    nodeId: entry.root ? rootIds[entry.rootIndex ?? (i % rootIds.length)] : 900 + i,
    label: entry.label,
  }));
  const instances = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  return {
    plan: { items, instances, count: items.length, itemCount: items.length },
    packed: { buffer: instances, instanceCount: items.length, strideFloats: INSTANCE_STRIDE_FLOATS },
  };
}

function glGameEvaluator(events, { reregister = true } = {}) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => {
        events.push(`game@${ts}`);
        if (reregister) win.requestAnimationFrame((ts2) => events.push(`game2@${ts2}`));
      });
    },
  });
}

// Assembly factory whose renderFrame drives beginFrame/drawPlan/endFrame
// with caller-supplied plans, recording the item labels of every draw so
// prefix/suffix slicing inside boot's wrapped drawPlan is observable.
function createPlanAssembly(events, planForFrame, { withDrawPlan = true } = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const record = { options: assemblyOptions, renderFrameCalls: [] };
    const renderer = {
      beginFrame() {
        events.push('beginFrame');
        return renderer;
      },
      endFrame() {
        events.push('endFrame');
      },
      dispose() {},
    };
    if (withDrawPlan) {
      renderer.drawPlan = (plan) => {
        events.push(`draw:${plan.items.map((it) => it.label).join(',')}`);
        return { drawCalls: 1, instanceCount: plan.items.length };
      };
    }
    const handle = {
      doc,
      renderer,
      record,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm810',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        record.renderFrameCalls.push(ts);
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const plans = [].concat(planForFrame(doc, ts));
        for (const p of plans) {
          if (typeof renderer.drawPlan === 'function') {
            renderer.drawPlan(p.plan, p.packed, { timestamp: ts, viewport: { ...VIEWPORT } });
          }
        }
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() {
        return {};
      },
      diagnostics() {
        return {};
      },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function webglBoot({ events, planForFrame, evaluator, composite, prePipeline, withDrawPlan } = {}) {
  const envBundle = createFakeEnv();
  const factory = createPlanAssembly(events, planForFrame, { withDrawPlan });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: (evaluator || glGameEvaluator(events)).evaluate,
      ...(composite ? { composite } : {}),
      deps: { createAssembly: factory },
    },
  });
  if (prePipeline) boot.compositePipeline = prePipeline;
  return { boot, envBundle, factory };
}

test('webgl2-3d split drain: root prefix -> game drain -> suffix, once per tick', async () => {
  const events = [];
  let seenPlan = null;
  const { boot, factory } = webglBoot({
    events,
    planForFrame(doc) {
      seenPlan = makePlan(doc, [
        { label: 'root0', root: true, rootIndex: 0 },
        { label: 'root1', root: true, rootIndex: 1 },
        { label: 'ui' },
      ]);
      return seenPlan;
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    events.length = 0;

    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.drainedCallbacks, 1, 'the single per-tick drain ran at the split point');
    assert.equal(
      buildScenePassGraph({
        doc: factory.instances[0].doc,
        plan: seenPlan.plan,
        mainCanvas: factory.instances[0].doc.getElementById('gl'),
        gameKind: '3d',
      }).insertionIndex,
      2,
      'fixture plan really carries a 2-item below-canvas DOM prefix',
    );
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:root0,root1', 'game@16', 'draw:ui', 'endFrame'],
      'game pass paints between the root background prefix and the remaining UI',
    );

    events.length = 0;
    const second = boot.render(32);
    assert.equal(second.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:root0,root1', 'game2@32', 'draw:ui', 'endFrame'],
      're-registered callback runs on the next tick, again at the split point',
    );
    assert.equal(boot.getDiagnostics().frames.compositeSnapshotCalls, 0);
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d split drain: root-only plan still drains the game at the split point', async () => {
  const events = [];
  const { boot } = webglBoot({
    events,
    planForFrame(doc) {
      return makePlan(doc, [
        { label: 'root0', root: true, rootIndex: 0 },
        { label: 'root1', root: true, rootIndex: 1 },
      ]);
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:root0,root1', 'game@16', 'endFrame'],
      'prefix === total: root prefix draws, game drains, empty suffix skipped',
    );
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d split drain: plan without root prefix drains before the whole draw', async () => {
  const events = [];
  const { boot } = webglBoot({
    events,
    planForFrame(doc) {
      return makePlan(doc, [{ label: 'ui' }]);
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'draw:ui', 'endFrame'],
      'no split applies: game drains right after beginFrame, before the UI draw',
    );
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d split drain: a second drawPlan in the same tick never re-runs the game loop', async () => {
  const events = [];
  const { boot } = webglBoot({
    events,
    evaluator: glGameEvaluator(events, { reregister: false }),
    planForFrame(doc) {
      const one = () => makePlan(doc, [
        { label: 'root0', root: true, rootIndex: 0 },
        { label: 'root1', root: true, rootIndex: 1 },
        { label: 'ui' },
      ]);
      return [one(), one()];
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'exactly one drain for the whole tick');
    assert.deepEqual(
      events,
      [
        'renderFrame', 'beginFrame',
        'draw:root0,root1', 'game@16', 'draw:ui',
        'draw:root0,root1', 'draw:ui',
        'endFrame',
      ],
      'second (segmented) drawPlan draws prefix+suffix with no second game drain',
    );
    assert.equal(boot.frameQueue.getStats().pending, 0);
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d split drain: dispose inside the split drain aborts the tick (no suffix, no shared-GL accounting)', async () => {
  const events = [];
  let bootRef = null;
  let disposeCount = 0;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__gl = win.document.getElementById('gl') ? win.document.getElementById('gl').getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => {
        events.push(`game@${ts}`);
        bootRef.dispose();
      });
    },
  });
  // Stub assembly whose renderer dispose is observable, mirroring the stub
  // in helpers.mjs, so the dispose ordering inside drawPlan is pinned.
  const factory = async (assemblyOptions) => {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() { events.push('beginFrame'); return renderer; },
      drawPlan(plan) {
        events.push(`draw:${plan.items.map((it) => it.label).join(',')}`);
        return { drawCalls: 1, instanceCount: plan.items.length };
      },
      endFrame() { events.push('endFrame'); },
      dispose() { events.push('rendererDispose'); },
    };
    return {
      doc,
      renderer,
      record: { options: assemblyOptions, renderFrameCalls: [] },
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm810-dispose',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const p = makePlan(doc, [
          { label: 'root0', root: true, rootIndex: 0 },
          { label: 'root1', root: true, rootIndex: 1 },
          { label: 'ui' },
        ]);
        renderer.drawPlan(p.plan, p.packed, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() { disposeCount += 1; events.push('assemblyDispose'); renderer.dispose(); },
    };
  };
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: factory },
    },
  });
  bootRef = boot;
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, false, 'dispose during the split drain aborts the frame (D3), no rendered:true');
    assert.equal(result.reason, 'disposed');
    assert.equal(result.drainedCallbacks, 1, 'the disposing callback ran exactly once');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:root0,root1', 'game@16', 'assemblyDispose', 'rendererDispose', 'endFrame'],
      'prefix drawn, callback disposes synchronously; suffix draw skipped, assembly endFrame is the stub no-op after teardown',
    );
    assert.equal(disposeCount, 1, 'assembly disposed exactly once inside the callback');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlFrames, 0, 'no shared-GL frame counted on a disposed boot');
    assert.equal(frames.renderedFrames, 0, 'the aborted tick is not counted as rendered');
    // A second render on the disposed boot fails closed without re-draining.
    assert.throws(
      () => boot.render(32),
      (err) => err && err.code === 'AIR_WEB_BOOT_DISPOSED',
      'render() after dispose throws instead of draining again',
    );
    assert.equal(boot.frameQueue.getStats().pending, 0, 'no double drain after dispose');
  } finally {
    try { boot.dispose(); } catch { /* already disposed */ }
  }
});

test('webgl2-3d split drain: drawPlan-less renderer falls back to draining once this tick', async () => {
  const events = [];
  const { boot } = webglBoot({
    events,
    withDrawPlan: false,
    planForFrame(doc) {
      return makePlan(doc, [{ label: 'ui' }]);
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'deferred drain is not lost when no drawPlan consumes it');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'endFrame'],
      'unified scene pass drains the game inside the drawPlan-less frame between beginFrame and endFrame',
    );
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d fallback drain: dispose inside the end-of-tick drain aborts the tick (no shared-GL accounting)', async () => {
  const events = [];
  let bootRef = null;
  let disposeCount = 0;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__gl = win.document.getElementById('gl') ? win.document.getElementById('gl').getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => {
        events.push(`game@${ts}`);
        bootRef.dispose();
      });
    },
  });
  // DrawPlan-less stub (no renderer.drawPlan): the deferred drain has no
  // split point to consume it, so it runs in render()'s end-of-tick fallback.
  const factory = async (assemblyOptions) => {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() { events.push('beginFrame'); return renderer; },
      endFrame() { events.push('endFrame'); },
      dispose() { events.push('rendererDispose'); },
    };
    return {
      doc,
      renderer,
      record: { options: assemblyOptions, renderFrameCalls: [] },
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm810-fallback-dispose',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() { disposeCount += 1; events.push('assemblyDispose'); renderer.dispose(); },
    };
  };
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: factory },
    },
  });
  bootRef = boot;
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, false, 'dispose during the fallback drain aborts the frame (D3), no rendered:true');
    assert.equal(result.reason, 'disposed');
    assert.equal(result.drainedCallbacks, 1, 'the fallback drain ran the disposing callback exactly once');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'assemblyDispose', 'rendererDispose', 'endFrame'],
      'unified scene pass runs the game drain after beginFrame; dispose tears down, then the stub endFrame is a no-op',
    );
    assert.equal(disposeCount, 1, 'assembly disposed exactly once inside the fallback callback');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlFrames, 0, 'no shared-GL frame counted on a disposed boot');
    assert.equal(frames.renderedFrames, 0, 'the aborted tick is not counted as rendered');
    // A second render on the disposed boot fails closed without re-draining.
    assert.throws(
      () => boot.render(32),
      (err) => err && err.code === 'AIR_WEB_BOOT_DISPOSED',
      'render() after dispose throws instead of draining again',
    );
    assert.equal(boot.frameQueue.getStats().pending, 0, 'no double drain after dispose');
  } finally {
    try { boot.dispose(); } catch { /* already disposed */ }
  }
});

test('canvas2d keeps the immediate pre-assembly drain (split-drain is webgl2-3d only)', async () => {
  const events = [];
  const envBundle = createFakeEnv();
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__ctx = record.win.document.getElementById('gl').getContext('2d');
      record.win.requestAnimationFrame((ts) => events.push(`game@${ts}`));
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly: createStubAssemblyFactory({ events }),
        createPresenter: createStubPresenterFactory({ events }),
      },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.equal(events[0], 'game@16', 'canvas2d drains before renderFrame as before');
  } finally {
    boot.dispose();
  }
});

test('composite hook delegates snapshot() to an explicit caller composite verbatim', async () => {
  const events = [];
  const userSnap = [];
  const sentinel = { ok: true, present() {}, release() {} };
  const { boot, factory } = webglBoot({
    events,
    composite: {
      composite() {},
      snapshot(ctx, opts) {
        userSnap.push([ctx, opts]);
        return sentinel;
      },
    },
    planForFrame(doc) {
      return makePlan(doc, [{ label: 'ui' }]);
    },
  });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(typeof hook.snapshot, 'function', 'boot hook exposes snapshot() (runtime hasCompositeSnapshot gate)');
    const ctx = segmentCtx();
    const opts = { throwOnError: true };
    assert.equal(hook.snapshot(ctx, opts), sentinel, 'caller snapshot result passes through untouched');
    assert.equal(userSnap.length, 1);
    assert.equal(userSnap[0][0], ctx);
    assert.equal(userSnap[0][1], opts);
    assert.equal(boot.compositePipeline, null, 'user composite wins; no boot default pipeline is created');
    assert.equal(boot.getDiagnostics().frames.compositeSnapshotCalls, 1);
  } finally {
    boot.dispose();
  }
});

test('composite hook delegates snapshot() to the boot-owned pipeline for backdrop segments only', async () => {
  const events = [];
  const fakePipeline = {
    snapshotCalls: [],
    compositeCalls: [],
    snapshot(ctx, opts) {
      this.snapshotCalls.push([ctx, opts]);
      return { ok: true, present() {}, release() {} };
    },
    composite(ctx) {
      this.compositeCalls.push(ctx);
      return { ok: true };
    },
    dispose() {},
  };
  const { boot, factory } = webglBoot({
    events,
    prePipeline: fakePipeline,
    planForFrame(doc) {
      return makePlan(doc, [{ label: 'ui' }]);
    },
  });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(typeof hook.snapshot, 'function');

    const ctx = segmentCtx();
    const opts = { throwOnError: true };
    const snap = hook.snapshot(ctx, opts);
    assert.ok(snap && snap.ok === true && typeof snap.present === 'function', 'pipeline snapshot result passes through');
    assert.equal(fakePipeline.snapshotCalls.length, 1);
    assert.equal(fakePipeline.snapshotCalls[0][0], ctx);
    assert.equal(fakePipeline.snapshotCalls[0][1], opts);

    const plain = hook.snapshot({ plan: { items: [{ nodeId: 1 }] }, viewport: { ...VIEWPORT }, timestamp: 32 });
    assert.equal(plain, null, 'backdrop-less snapshot request returns null (no composite work)');
    assert.equal(fakePipeline.snapshotCalls.length, 1, 'no pipeline snapshot for backdrop-less requests');

    // M1511: classic post-draw composite with BACKDROP_BLUR items is removed; the hook fails
    // closed instead of self-blurring the element's own background.
    assert.throws(
      () => hook.composite({ plan: { items: [BACKDROP_ITEM] }, packed: { instanceCount: 1 }, viewport: { ...VIEWPORT }, timestamp: 48 }),
      (err) => err && err.code === 'RENDER_CONTRACT_INVALID' && /classic post-draw composite fallback/.test(err.message),
      'post-draw backdrop composite fails closed',
    );
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.compositeSnapshotCalls, 2);
    assert.equal(frames.compositeCalls, 1);
    assert.equal(frames.compositeBackdropRuns, 0);
  } finally {
    boot.dispose();
  }
});

test('composite hook snapshot() fails closed without GL (RenderContractError, no silent null)', async () => {
  const envBundle = createFakeEnv({ webgl2: null });
  const events = [];
  const factory = createPlanAssembly(events, (doc) => makePlan(doc, [{ label: 'ui' }]));
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div id="ui">x</div></body></html>',
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: createRecordingEvaluator({}).evaluate,
      deps: { createAssembly: factory },
    },
  });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(typeof hook.snapshot, 'function');
    assert.throws(
      () => hook.snapshot(segmentCtx()),
      (err) => err && err.code === 'RENDER_CONTRACT_INVALID' && /shared WebGL2 context/.test(err.message),
      'no GL reachable: pre-draw backdrop snapshot fails closed instead of returning null',
    );
    assert.throws(
      () => hook.composite({ plan: { items: [BACKDROP_ITEM] } }),
      (err) => err && err.code === 'RENDER_CONTRACT_INVALID',
      'post-draw backdrop composite is removed even without GL',
    );
    assert.equal(boot.getDiagnostics().frames.compositeSnapshotCalls, 1);
  } finally {
    boot.dispose();
  }
});
