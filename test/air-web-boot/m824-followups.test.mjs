// M824: follow-ups after the M810 split drain.
//
// 1. User composite snapshot asymmetry: M810 delegated `snapshot()` to the
//    boot-owned pipeline whenever the caller supplied no `snapshot()`,
//    including callers that supplied a `composite()`/`present()` of their
//    own. On the `composite()` route an explicit caller composite owns the
//    pass verbatim (M737), so the snapshot route must mirror it: a caller
//    `snapshot()` wins verbatim, a caller without one gets `null` (runtime
//    classic fallback re-enters the caller's own composite), and no boot
//    pipeline is built for a caller-owned pass.
// 2. SVG bridge re-stamp: `attachRuntimeResourceMap` re-stamped the live
//    map on every attach, clobbering a caller-provided `svgResourceOf`
//    member and churning the bridge identity on the shared-map path. The
//    stamp is now idempotent, never clobbers a caller bridge, and still
//    lands exactly once on a distinct runtime map.
// 3. Mode-flip fail-safe: auto mode flipped to canvas2d BEFORE creating
//    the presenter, so a presenter failure half-flipped the pipeline
//    (resolved mode canvas2d, no presenter, switch counted, hooks
//    installed for a mode that never landed). The flip now acquires the
//    presenter first; a failure records a mode-switch error, keeps the
//    previous mode, and retries on a later tick.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const BACKDROP_ITEM = { kind: 8, role: 'backdrop-blur' };
const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';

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

function glGameEvaluator(events) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => events.push(`game@${ts}`));
    },
  });
}

// Minimal assembly whose handle exposes caller-chosen resourceMap/composite
// wiring hooks, driving the boot composite hook only on explicit test calls.
function createControllableAssembly(events, { resourceMap, onCreate } = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const record = { options: assemblyOptions, renderFrameCalls: [] };
    const renderer = {
      beginFrame() { events.push('beginFrame'); return renderer; },
      drawPlan() { events.push('drawPlan'); return { drawCalls: 1, instanceCount: 0 }; },
      endFrame() { events.push('endFrame'); },
      dispose() {},
    };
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
            source: 'm824',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        record.renderFrameCalls.push(ts);
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        renderer.drawPlan({ items: [] }, { instanceCount: 0 }, { timestamp: ts });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 0, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    if (resourceMap !== undefined) handle.resourceMap = resourceMap;
    instances.push(handle);
    if (typeof onCreate === 'function') onCreate(handle, assemblyOptions);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function webglBoot({ events, composite, factory, prePipeline } = {}) {
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      ...(composite ? { composite } : {}),
      deps: { createAssembly: factory || createControllableAssembly(events) },
    },
  });
  if (prePipeline) boot.compositePipeline = prePipeline;
  return { boot, envBundle };
}

test('m824 snapshot asymmetry: composite-only caller owns the pass, snapshot returns null and builds no pipeline', async () => {
  const events = [];
  const userCalls = [];
  const { boot } = webglBoot({
    events,
    composite: {
      composite(ctx) { userCalls.push(ctx); return { user: true }; },
    },
  });
  try {
    await boot.init();
    const hook = boot.runtimeHandle.record.options.composite;
    assert.equal(typeof hook.snapshot, 'function', 'hook still exposes snapshot() for the runtime gate');
    const ctx = segmentCtx();
    assert.equal(hook.snapshot(ctx), null, 'no caller snapshot(): null classic fallback, not the boot pipeline');
    assert.equal(boot.compositePipeline, null, 'caller-owned pass never builds the boot-owned pipeline');
    const bootFrames = boot.getDiagnostics().frames;
    assert.equal(bootFrames.compositeSnapshotCalls, 1);
    assert.equal(bootFrames.compositeBackdropRuns, 0, 'no backdrop run counted for work the caller never ran');
    // The classic fallback re-enters the caller's own composite verbatim.
    assert.deepEqual(hook.composite(ctx), { user: true });
    assert.equal(userCalls.length, 1);
    assert.equal(userCalls[0], ctx);
    assert.equal(boot.getDiagnostics().frames.compositeCalls, 1);
  } finally {
    boot.dispose();
  }
});

test('m824 snapshot asymmetry: present-only caller gets null snapshot and keeps its present route', async () => {
  const events = [];
  const presentCalls = [];
  const { boot } = webglBoot({
    events,
    composite: {
      present(ctx) { presentCalls.push(ctx); return { viaPresent: true }; },
    },
  });
  try {
    await boot.init();
    const hook = boot.runtimeHandle.record.options.composite;
    assert.equal(hook.snapshot(segmentCtx()), null, 'present-only caller reports no snapshot capability');
    assert.equal(boot.compositePipeline, null, 'no boot pipeline built for a present-owned pass');
    const ctx = { plan: { items: [BACKDROP_ITEM] }, viewport: { ...VIEWPORT }, timestamp: 32 };
    assert.deepEqual(hook.composite(ctx), { viaPresent: true }, 'present alias still honored on the composite route');
    assert.equal(presentCalls.length, 1);
    assert.equal(presentCalls[0], ctx);
    assert.equal(boot.getDiagnostics().frames.compositeBackdropRuns, 0);
  } finally {
    boot.dispose();
  }
});

test('m824 snapshot asymmetry: caller snapshot wins verbatim even when a pre-seeded pipeline exists', async () => {
  const events = [];
  const userSnap = [];
  const sentinel = { ok: true, present() {}, release() {} };
  const fakePipeline = {
    snapshotCalls: 0,
    snapshot() { this.snapshotCalls += 1; return { ok: true, present() {}, release() {} }; },
    composite() { return { ok: true }; },
    dispose() {},
  };
  const { boot } = webglBoot({
    events,
    composite: {
      composite() {},
      snapshot(ctx, opts) { userSnap.push([ctx, opts]); return sentinel; },
    },
    prePipeline: fakePipeline,
  });
  try {
    await boot.init();
    const hook = boot.runtimeHandle.record.options.composite;
    const ctx = segmentCtx();
    const opts = { throwOnError: true };
    assert.equal(hook.snapshot(ctx, opts), sentinel, 'caller snapshot passes through untouched');
    assert.equal(userSnap.length, 1);
    assert.equal(userSnap[0][0], ctx);
    assert.equal(userSnap[0][1], opts);
    assert.equal(fakePipeline.snapshotCalls, 0, 'pre-seeded pipeline never shadows a caller snapshot');
  } finally {
    boot.dispose();
  }
});

test('m824 svg bridge: caller-provided svgResourceOf on the runtime map is never clobbered', async () => {
  const events = [];
  let callerBridgeCalls = 0;
  const callerBridge = () => { callerBridgeCalls += 1; return 'caller-key'; };
  // Distinct runtime map (assembly returns its own container) carrying the
  // caller's bridge: attach must adopt it, not redefine over it.
  const runtimeMap = new Map();
  Object.defineProperty(runtimeMap, 'svgResourceOf', {
    value: callerBridge,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const factory = createControllableAssembly(events, { resourceMap: runtimeMap });
  const { boot } = webglBoot({ events, factory });
  try {
    await boot.init();
    assert.equal(boot.resourceMap, runtimeMap, 'runtime map adopted as the live map');
    assert.equal(runtimeMap.svgResourceOf, callerBridge, 'caller bridge identity preserved across attach');
    assert.equal(runtimeMap.svgResourceOf({ nodeType: 1 }), 'caller-key');
    assert.equal(callerBridgeCalls, 1);
  } finally {
    boot.dispose();
  }
});

test('m824 svg bridge: shared boot map keeps one bridge identity across attach (no re-stamp churn)', async () => {
  const events = [];
  let bridgeAtCreate = null;
  const factory = createControllableAssembly(events, {
    onCreate(handle, assemblyOptions) {
      bridgeAtCreate = assemblyOptions.resourceMap.svgResourceOf;
      // Assembly adopts the boot map verbatim (no handle.resourceMap), so
      // attachRuntimeResourceMap sees the same object it already stamped.
      assert.equal(handle.resourceMap, undefined);
    },
  });
  const { boot } = webglBoot({ events, factory });
  try {
    await boot.init();
    assert.equal(typeof bridgeAtCreate, 'function', 'bridge stamped on the boot map before assembly creation');
    assert.equal(boot.resourceMap.svgResourceOf, bridgeAtCreate, 'same-map attach does not redefine the bridge');
    // The stamped bridge still resolves through live state (null for an
    // unregistered node), proving the retained closure is the boot bridge.
    assert.equal(boot.resourceMap.svgResourceOf({ nodeType: 1 }), null);
  } finally {
    boot.dispose();
  }
});

test('m824 mode-flip: canvas2d presenter failure keeps the previous mode and retries next tick', async () => {
  const html = '<html><body><div id="app">x</div><script>late</script></body></html>';
  let presenterShouldFail = true;
  const presenterStub = createStubPresenterFactory();
  const flakyPresenter = (presenterOptions) => {
    if (presenterShouldFail) throw new Error('presenter unavailable (injected)');
    return presenterStub(presenterOptions);
  };
  flakyPresenter.instances = presenterStub.instances;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__made = false;
      win.__loop = () => {
        win.requestAnimationFrame(win.__loop);
        if (win.__made) return;
        win.__made = true;
        const canvas = win.document.createElement('canvas');
        canvas.id = 'late';
        canvas.width = 40;
        canvas.height = 20;
        win.document.body.appendChild(canvas);
        win.__ctx = canvas.getContext('2d');
        win.__ctx.fillRect(0, 0, 4, 4);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const stubAssembly = createStubAssemblyFactory();
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stubAssembly, createPresenter: flakyPresenter },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'dom-ui');
    assert.equal(boot.detectedMode, 'dom-ui');

    // Tick 1: the drain creates the canvas, auto-detection sees canvas2d,
    // but presenter creation fails. The flip must not land.
    const failedFlip = boot.render(16);
    assert.equal(boot.detectedMode, 'canvas2d', 'detection still records canvas2d');
    assert.equal(boot.mode, 'dom-ui', 'resolved mode stays on the previous mode after a presenter failure');
    assert.equal(failedFlip.mode, 'dom-ui', 'frame reports the mode that actually presented');
    assert.equal(boot.presenter, null, 'no half-installed presenter');
    assert.equal(boot.getDiagnostics().modeSwitches, 0, 'the failed flip is not counted as a switch');
    assert.equal(
      boot.errors.filter((e) => e.phase === 'mode-switch').length,
      1,
      'the presenter failure is recorded once, never thrown into the frame',
    );
    assert.equal(presenterStub.instances.length, 0, 'no presenter was constructed on the failed tick');

    // Tick 2: the transient failure clears; the same canvas now flips for real.
    presenterShouldFail = false;
    const landedFlip = boot.render(32);
    assert.equal(landedFlip.mode, 'canvas2d', 'retry flips on the next tick');
    assert.equal(boot.mode, 'canvas2d');
    assert.equal(boot.detectedMode, 'canvas2d');
    assert.equal(presenterStub.instances.length, 1, 'presenter constructed exactly once, on the landing tick');
    assert.equal(boot.presenter, presenterStub.instances[0]);
    assert.equal(boot.getDiagnostics().modeSwitches, 1, 'only the landed flip counts');
  } finally {
    boot.dispose();
  }
});
