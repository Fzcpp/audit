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
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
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
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      ...(composite ? { composite } : {}),
      deps: { createAssembly: factory || createControllableAssembly(events) },
    },
  });
  if (prePipeline) boot.compositePipeline = prePipeline;
  return { boot, envBundle };
}

test('m824 snapshot asymmetry: composite-only caller owns the pass, pre-draw snapshot fails closed with no pipeline', async () => {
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
    assert.throws(
      () => hook.snapshot(ctx),
      (err) => err instanceof RenderContractError && /snapshot/.test(err.message),
      'caller composite without snapshot() fails closed (classic post-draw fallback removed)',
    );
    assert.equal(boot.compositePipeline, null, 'caller-owned pass never builds the boot-owned pipeline');
    const bootFrames = boot.getDiagnostics().frames;
    assert.equal(bootFrames.compositeSnapshotCalls, 1);
    assert.equal(bootFrames.compositeBackdropRuns, 0, 'no backdrop run counted for work the caller never ran');
    // The caller's own composite stays reachable verbatim for non-backdrop plans.
    assert.deepEqual(hook.composite(ctx), { user: true });
    assert.equal(userCalls.length, 1);
    assert.equal(userCalls[0], ctx);
    assert.equal(boot.getDiagnostics().frames.compositeCalls, 1);
  } finally {
    boot.dispose();
  }
});

test('m824 snapshot asymmetry: present-only caller fails closed on pre-draw snapshot and keeps its present route', async () => {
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
    assert.throws(
      () => hook.snapshot(segmentCtx()),
      (err) => err instanceof RenderContractError && /snapshot/.test(err.message),
      'present-only caller reports no snapshot capability and fails closed',
    );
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
