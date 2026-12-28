// M1426: truthful composite snapshot counters (boot diagnostics).
//
// On pages whose backdrop blur runs through the segmented pre-draw path,
// the runtime calls the boot hook's `snapshot()` (plus its `present()`)
// instead of the classic `composite()`, so the classic-only counters
// `compositeCalls` / `compositeBackdropRuns` stay 0 even while backdrop
// blur visibly runs. The boot hook now also counts delegated snapshots
// that succeed with `itemCount > 0` backdrop items into
// `compositeSnapshotBackdropRuns`, and folds those items into the
// `compositeBackdropRuns` total. Counters only: delegation, return
// values and GL work are unchanged.
//
// This file is pure Node (fake env + controllable assembly, no Chrome):
// it drives the boot-owned-pipeline and caller-owned snapshot routes
// through the same `segmentCtx()` shape the runtime produces, and pins
// the additive diagnostics contract (new keys appear only once > 0).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createFakeEnv, createRecordingEvaluator } from './helpers.mjs';

const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const BACKDROP_ITEM = { kind: 8, role: 'backdrop-blur' };
const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';

function segmentCtx({ backdropCount = 1 } = {}) {
  const backdropItems = Array.from({ length: backdropCount }, (_, i) => ({ itemIndex: i, item: BACKDROP_ITEM }));
  return {
    plan: { items: [BACKDROP_ITEM] },
    packed: { instanceCount: 1 },
    viewport: { ...VIEWPORT },
    timestamp: 16,
    backdropItems,
    backdropBlurs: [...backdropItems.map((e) => e.item)],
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

// Minimal controllable assembly (mirrors m824's harness): exposes the boot
// composite hook on `record.options` so tests can invoke it directly.
function createControllableAssembly(events) {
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
            source: 'm1426',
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
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function webglBoot({ events, composite, prePipeline } = {}) {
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
      deps: { createAssembly: createControllableAssembly(events) },
    },
  });
  if (prePipeline) boot.compositePipeline = prePipeline;
  return { boot };
}

test('m1426: boot-owned segmented snapshot counts truthful backdrop runs (itemCount > 0)', async () => {
  const events = [];
  const sentinel = { ok: true, itemCount: 2, present() {}, release() {} };
  const fakePipeline = {
    snapshotCalls: [],
    compositeCalls: [],
    snapshot(ctx, opts) {
      this.snapshotCalls.push([ctx, opts]);
      return sentinel;
    },
    composite(ctx) {
      this.compositeCalls.push(ctx);
      return { ok: true };
    },
    dispose() {},
  };
  const { boot } = webglBoot({ events, prePipeline: fakePipeline });
  try {
    await boot.init();
    const hook = boot.runtimeHandle.record.options.composite;
    const ctx = segmentCtx({ backdropCount: 2 });
    const result = hook.snapshot(ctx);
    assert.equal(result, sentinel, 'delegated snapshot result passes through untouched');
    assert.equal(fakePipeline.snapshotCalls.length, 1);
    assert.equal(fakePipeline.snapshotCalls[0][0], ctx);

    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.compositeSnapshotCalls, 1);
    assert.equal(
      frames.compositeSnapshotBackdropRuns,
      2,
      'snapshot backdrop items counted (delegated itemCount)',
    );
    assert.equal(
      frames.compositeBackdropRuns,
      2,
      'total backdrop runs now include the segmented snapshot items',
    );
    assert.equal(frames.compositeCalls, 0, 'classic composite() never ran on the segmented path');
    // Diagnostics stay JSON-cloneable (shaped report carries these verbatim).
    assert.deepEqual(
      JSON.parse(JSON.stringify(boot.getDiagnostics().frames)),
      boot.getDiagnostics().frames,
    );
  } finally {
    boot.dispose();
  }
});

test('m1426: caller-owned snapshot with itemCount counts too; itemCount-less results do not', async () => {
  const events = [];
  const sentinel = { ok: true, itemCount: 3, present() {}, release() {} };
  const { boot } = webglBoot({
    events,
    composite: {
      composite() {},
      snapshot() { return sentinel; },
    },
  });
  try {
    await boot.init();
    const hook = boot.runtimeHandle.record.options.composite;
    assert.equal(hook.snapshot(segmentCtx()), sentinel, 'caller snapshot passes through untouched');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.compositeSnapshotCalls, 1);
    assert.equal(frames.compositeSnapshotBackdropRuns, 3);
    assert.equal(frames.compositeBackdropRuns, 3);
  } finally {
    boot.dispose();
  }
});

test('m1426: m810 sentinel snapshots (no itemCount) and backdrop-less requests stay uncounted; legacy frames shape kept', async () => {
  const events = [];
  const fakePipeline = {
    snapshotCalls: 0,
    snapshot() { this.snapshotCalls += 1; return { ok: true, present() {}, release() {} }; },
    composite() { return { ok: true }; },
    dispose() {},
  };
  const { boot } = webglBoot({ events, prePipeline: fakePipeline });
  try {
    await boot.init();
    const hook = boot.runtimeHandle.record.options.composite;
    // Same sentinel shape as the pre-M1426 m810/m824 tests: ok without an
    // itemCount field — no backdrop items can be claimed from it.
    const snap = hook.snapshot(segmentCtx());
    assert.ok(snap && snap.ok === true);
    const plain = hook.snapshot({ plan: { items: [{ nodeId: 1 }] }, viewport: { ...VIEWPORT }, timestamp: 32 });
    assert.equal(plain, null, 'backdrop-less snapshot returns null (classic fallback)');
    assert.equal(fakePipeline.snapshotCalls, 1);

    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.compositeSnapshotCalls, 2);
    assert.equal(frames.compositeBackdropRuns, 0, 'no itemCount evidence: total stays 0');
    assert.equal(
      'compositeSnapshotBackdropRuns' in frames,
      false,
      'additive key appears only once > 0 (legacy frames keep their exact shape)',
    );
    // M1511: classic post-draw backdrop composite is removed and fails closed;
    // the total backdrop-run counter stays at the snapshot-observed count (0 here).
    assert.throws(
      () => hook.composite({ plan: { items: [BACKDROP_ITEM] }, packed: { instanceCount: 1 }, viewport: { ...VIEWPORT }, timestamp: 48 }),
      (err) => err && err.code === 'RENDER_CONTRACT_INVALID',
    );
    const after = boot.getDiagnostics().frames;
    assert.equal(after.compositeCalls, 1);
    assert.equal(after.compositeBackdropRuns, 0);
    assert.equal('compositeSnapshotBackdropRuns' in after, false);
  } finally {
    boot.dispose();
  }
});

// Pure-Node only: no browser is launched anywhere above (fake env +
// controllable assembly drive the hook directly). A grep-based check for
// process-spawning APIs in this file is run externally in verification.
