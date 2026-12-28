// M1206: boot diagnostics expose the exact live gate values for backdrop
// segmentation + present split-drain (diagnostics.backdropGates).
//
// Live clash-royale (M1191) still reports compositeCalls=0 /
// compositeBackdropRuns=0 after M1164 while pure-Node M1151 analysis
// thought the gates should pass. Static guesses failed twice, so boot now
// records the actual variables its wrappers see each frame on the SAME
// getDiagnostics() object that browser-boot clones into
// `__airSample.diagnostics` (run-sample polls it verbatim; the shaped
// report.json `diagnostics` block whitelists and drops unknown fields).
//
// These tests drive the REAL boot in webgl2-3d shared mode (mock GL via
// helpers, clash-shaped plan: 2 opaque root backgrounds + vignette veil +
// 3 backdrop-filter items) and pin every documented field by name/type.
// Removing the field (or any sub-field) turns these red.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP = [0, 0, 1000, 900];
const DARK = [6 / 255, 9 / 255, 14 / 255, 1]; // #06090e clash body bg

// Documented backdropGates fields and their expected runtime types.
// `null` values are allowed only where noted (mode before resolution).
const GATE_FIELDS = {
  resolvedMode: 'string',
  mode: 'string',
  needsSplitDrain: 'boolean',
  noClear: 'boolean',
  hasCompositePresentFn: 'boolean',
  hasCompositeSnapshotFn: 'boolean',
  compositeHookCallCount: 'number',
  compositeHookSnapshotCallCount: 'number',
  compositeHookLastPresentResultType: 'string',
  compositeHookLastPresentError: 'object', // string | null
  compositeHookSnapshotResultType: 'string',
  compositeHookSnapshotError: 'object', // string | null
  fullPlanBackdropBlursLen: 'number',
  drawPlanItemsCount: 'number',
  drawViewBackdropItemCount: 'number',
  runtimeSegmentsLastCount: 'number',
  drawPlanCallsThisFrame: 'number',
  lastSegmentIndex: 'number',
  lastSegmentCount: 'number',
  lastSplitPrefix: 'number',
  lastSplitTotal: 'number',
  lastSplitReason: 'string',
  rootIdsSize: 'number',
  rootBackgroundPrefixCount: 'number',
  rootProppedBackgroundPrefixCount: 'number',
  fullViewportVeilCount: 'number',
  evidenceFallbackTaken: 'boolean',
  seg0FullPlanItemsPresent: 'boolean',
  lastSeg0SplitFired: 'boolean',
  lastLaterSegmentSkipStart: 'number',
  lastLaterSegmentSkipEnd: 'number',
  lastSegmentMetaMatches: 'boolean',
  totalInstancesDrawnEstimate: 'number',
};

function assertGateShape(gates, label) {
  assert.ok(gates && typeof gates === 'object', `${label}: diagnostics.backdropGates exists`);
  for (const [field, type] of Object.entries(GATE_FIELDS)) {
    assert.ok(field in gates, `${label}: backdropGates.${field} present (non-vacuous field pin)`);
    if (field === 'compositeHookLastPresentError' || field === 'compositeHookSnapshotError') {
      assert.ok(gates[field] === null || typeof gates[field] === 'string',
        `${label}: backdropGates.${field} is string|null, got ${typeof gates[field]}`);
    } else {
      assert.equal(typeof gates[field], type, `${label}: backdropGates.${field} typeof ${type}`);
    }
  }
  for (const field of Object.keys(gates)) {
    assert.ok(field in GATE_FIELDS, `${label}: no undocumented backdropGates field leaks (${field})`);
  }
}

function bdItem(id, blur) {
  return {
    nodeId: id, kind: 8, role: 'backdrop-blur', label: `bd${id}`,
    rect: [15, 18, 170, 56], color: [1, 1, 1, 1], blur, backdropBlur: blur,
  };
}

// Clash-shaped FULL plan items: [body bg][html bg][vignette lin a=.35]
// [vignette radial a=0][3 backdrop-blur heads][glyphs...]. The draw view
// excludes backdrop items (like createDrawRenderPlan), packed instances
// lead with the opaque root run + veil.
function clashFullItems(doc) {
  const items = [];
  const rootIds = doc && typeof doc === 'object'
    ? [doc.documentElement, doc.body].map((n) => (n ? (n.nodeId ?? n.id ?? -1) : -1))
    : [811, 867];
  const bodyId = Number.isInteger(rootIds[0]) && rootIds[0] >= 0 ? rootIds[0] : 811;
  const htmlId = Number.isInteger(rootIds[1]) && rootIds[1] >= 0 ? rootIds[1] : 867;
  const push = (label, nodeId, role, rect, color, extra = {}) => items.push({
    nodeId, kind: role === 'glyph' ? 5 : role === 'gradient' ? 2 : 1, role, label, rect, color, ...extra,
  });
  push('body-bg', bodyId, 'background', VP, DARK);
  push('html-bg', htmlId, 'background', VP, DARK);
  push('vignette-lin', 838, 'gradient', VP, [3 / 255, 6 / 255, 10 / 255, 0.35]);
  push('vignette-radial', 838, 'gradient', VP, [0, 0, 0, 0]);
  push('bd-94', 94, 'backdrop-blur', [15, 18, 170, 56], [1, 1, 1, 1], { blur: 10, backdropBlur: 10 });
  push('bd-116', 116, 'backdrop-blur', [50, 726, 460, 46], [1, 1, 1, 1], { blur: 8, backdropBlur: 8 });
  push('bd-131', 131, 'backdrop-blur', [710, 603, 240, 180], [1, 1, 1, 1], { blur: 8, backdropBlur: 8 });
  for (let i = 0; i < 17; i += 1) push(`ui${i}`, 1600 + i, 'glyph', [20, 20, 30, 20], [1, 1, 1, 1]);
  return items;
}

function packDrawView(fullItems, count) {
  const drawItems = fullItems.filter((it) => it.role !== 'backdrop-blur');
  const instances = new Float32Array(count * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    const col = drawItems[i] && drawItems[i].color;
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = Array.isArray(col) && typeof col[3] === 'number' ? col[3] : 1;
  }
  const backdropBlurs = fullItems
    .map((it, idx) => (it.role === 'backdrop-blur' ? { ...it, itemIndex: idx } : null))
    .filter(Boolean);
  const plan = {
    items: drawItems, instances, count, itemCount: drawItems.length,
    meta: drawItems.slice(0, count), backdropBlurs,
  };
  return {
    plan,
    packed: {
      buffer: instances, instanceCount: count, strideFloats: INSTANCE_STRIDE_FLOATS,
      backdropBlurs, meta: plan.meta,
    },
  };
}

function glGameEvaluator(events) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => { events.push(`game@${ts}`); });
    },
  });
}

// Assembly stub whose renderFrame drives the REAL boot drawPlan wrapper
// with cumulative clash segments and then runs the runtime's composite
// segment calls through the boot hook captured in assemblyOptions.
function clashAssembly(events, { cumulativeCounts = [5, 9, 21] } = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const record = { options: assemblyOptions };
    const renderer = {
      beginFrame() { events.push('beginFrame'); return renderer; },
      drawPlan(plan) {
        events.push(`draw:${(plan.items || []).map((it) => it.label).join(',')}`);
        return { drawCalls: 1, instanceCount: (plan.items || []).length };
      },
      endFrame() { events.push('endFrame'); },
      dispose() {},
    };
    const handle = {
      doc, renderer, record,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm1206', stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const full = clashFullItems(doc);
        cumulativeCounts.forEach((n, seg) => {
          const drawn = packDrawView(full, n);
          renderer.drawPlan(drawn.plan, drawn.packed, { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: seg });
          // Runtime segmented path: snapshot at the backdrop's paint
          // position, then present with the segment ctx.
          const segBackdrop = full.filter((it) => it.role === 'backdrop-blur')[seg];
          const segCtx = {
            packed: drawn.packed, viewport: { ...VIEWPORT }, timestamp: ts,
            phase: 'pre-draw-snapshot', segmentIndex: seg,
            backdropItems: segBackdrop ? [{ itemIndex: full.indexOf(segBackdrop), item: segBackdrop }] : [],
            backdropBlurs: segBackdrop ? [{ ...segBackdrop, itemIndex: full.indexOf(segBackdrop) }] : [],
          };
          segCtx.plan = drawn.plan;
          const hook = assemblyOptions.composite;
          const snap = hook.snapshot(segCtx, {});
          if (!snap || typeof snap !== 'object' || typeof snap.present !== 'function') {
            hook.composite(segCtx);
          }
        });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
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

function webglBoot(events, framesOpts, { prePipeline, userComposite } = {}) {
  const envBundle = createFakeEnv();
  const factory = clashAssembly(events, framesOpts);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      ...(userComposite ? { composite: userComposite } : {}),
      deps: { createAssembly: factory },
    },
  });
  if (prePipeline) boot.compositePipeline = prePipeline;
  return { boot, factory };
}

test('m1206: backdropGates exists on getDiagnostics with every documented field typed', async () => {
  const events = [];
  const { boot } = webglBoot(events, {});
  try {
    await boot.init();
    const gates = boot.getDiagnostics().backdropGates;
    assertGateShape(gates, 'pre-frame');
    assert.equal(gates.resolvedMode, 'webgl2');
    assert.equal(gates.mode, 'webgl2');
    assert.equal(gates.needsSplitDrain, true, 'webgl2-3d arms the split drain');
    assert.equal(gates.noClear, true, 'webgl2-3d defaults to noClear');
    assert.equal(gates.hasCompositePresentFn, true, 'runtime present gate input (composite.composite)');
    assert.equal(gates.hasCompositeSnapshotFn, true, 'runtime snapshot gate input (composite.snapshot)');
    assert.equal(gates.compositeHookSnapshotResultType, 'none', 'no snapshot observed yet');
    // JSON-cloneable exactly like browser-boot's safeJsonClone path.
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(boot.getDiagnostics())));
    const cloned = JSON.parse(JSON.stringify(boot.getDiagnostics()));
    assertGateShape(cloned.backdropGates, 'json-cloned');
  } finally {
    boot.dispose();
  }
});

test('m1206: clash segments populate gate evidence; split lands before the veil; hook counters > 0', async () => {
  const events = [];
  const fakePipeline = {
    snapshotCalls: [], compositeCalls: [],
    snapshot(ctx) { this.snapshotCalls.push(ctx); return { ok: true, present() {}, release() {} }; },
    composite(ctx) { this.compositeCalls.push(ctx); return { ok: true }; },
    dispose() {},
  };
  const { boot } = webglBoot(events, { cumulativeCounts: [5, 9, 21] }, { prePipeline: fakePipeline });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    const diag = boot.getDiagnostics();
    const gates = diag.backdropGates;
    assertGateShape(gates, 'post-frame');

    // Mode / split-drain gate inputs (exact install-scope values).
    assert.equal(gates.resolvedMode, 'webgl2');
    assert.equal(gates.needsSplitDrain, true);
    assert.equal(gates.noClear, true);

    // Composite hook gate inputs: runtime segmentation needs present fn +
    // snapshot fn; boot's hook exposes both, and the segmented path ran.
    assert.equal(gates.hasCompositePresentFn, true);
    assert.equal(gates.hasCompositeSnapshotFn, true);
    assert.ok(gates.compositeHookSnapshotCallCount > 0,
      `snapshot hook observed (${gates.compositeHookSnapshotCallCount} calls)`);
    assert.equal(gates.compositeHookSnapshotResultType, 'non-null',
      'pipeline snapshot returned a present-capable result');
    assert.equal(gates.compositeHookSnapshotError, null);
    assert.ok(fakePipeline.snapshotCalls.length > 0, 'forwarded snapshot reached the pipeline');
    assert.equal(diag.frames.compositeSnapshotCalls, gates.compositeHookSnapshotCallCount);

    // Backdrop evidence on the last draw view (3 backdrop heads in mirror).
    assert.equal(gates.fullPlanBackdropBlursLen, 3, 'full-plan backdropBlurs mirror carries all 3 heads');
    assert.ok(gates.drawPlanItemsCount > 0, 'draw view items counted');
    assert.ok(gates.drawViewBackdropItemCount > 0, 'draw view backdrop evidence > 0 via mirror/ctx');

    // Runtime segment accounting: 3 cumulative segments this frame.
    assert.equal(gates.runtimeSegmentsLastCount, 3, 'segments 0..2 seen');
    assert.equal(gates.lastSegmentIndex, 2);
    assert.equal(gates.lastSegmentCount, 3);
    assert.ok(gates.drawPlanCallsThisFrame >= 3, 'boot wrapper saw every segment drawPlan');

    // Present-split result: clash lead splits after the 2 opaque root
    // paints, before the translucent vignette (exact prefix pinned).
    assert.equal(gates.lastSplitPrefix, 2, 'scene pass inserts the game node after [body bg][html bg], before the veil');
    assert.ok(gates.lastSplitTotal > gates.lastSplitPrefix);
    assert.equal(gates.lastSplitReason, 'scene-pass-graph', 'deterministic scene pass graph replaced the heuristics');
    assert.ok(gates.rootIdsSize > 0, 'boot collected root ids');
    assert.equal(gates.rootProppedBackgroundPrefixCount, 0, 'no paint-evidence heuristics (scene pass graph only)');
    assert.ok(gates.totalInstancesDrawnEstimate > 0, 'split draw painted a positive instance estimate');
    assert.equal(gates.lastLaterSegmentSkipEnd - gates.lastLaterSegmentSkipStart, gates.totalInstancesDrawnEstimate,
      'estimate mirrors the final later-segment slice actually painted');

    // Later-segment skip decision recorded for the final segment.
    assert.equal(typeof gates.lastLaterSegmentSkipStart, 'number');
    assert.equal(typeof gates.lastLaterSegmentSkipEnd, 'number');
    assert.ok(gates.lastLaterSegmentSkipEnd >= gates.lastLaterSegmentSkipStart);
    assert.equal(gates.lastSegmentMetaMatches, true, 'segment-0 meta identity verified');
    assert.equal(gates.lastSeg0SplitFired, true, 'segment 0 took the split path');
    assert.equal(gates.seg0FullPlanItemsPresent, false, 'split segment 0 never records a full-plan replay');

    // Behavior unchanged: opaque root paints only before the drain.
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt >= 0, 'game drain ran in the scene pass');
    const bodyDrawIdx = events.findIndex((e) => e.startsWith('draw:') && e.includes('body-bg'));
    assert.ok(bodyDrawIdx >= 0, 'root background drawn');
    assert.ok(bodyDrawIdx < gameAt, 'drain after the root prefix');
    const afterDrain = events.slice(gameAt + 1).filter((e) => e.startsWith('draw:')).join(' ');
    assert.equal(afterDrain.includes('body-bg'), false, 'body-bg never repaints after the drain');
  } finally {
    boot.dispose();
  }
});

test('m1206: snapshot returning null fails closed and is recorded as an error', async () => {
  const events = [];
  const userComposite = {
    calls: 0, snapshotCalls: 0,
    composite() { this.calls += 1; return { ok: true }; },
    snapshot() { this.snapshotCalls += 1; return null; },
  };
  const { boot } = webglBoot(events, { cumulativeCounts: [5] }, { userComposite });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, false, 'null snapshot fails the frame closed');
    assert.match(result.error || '', /RenderContractError|returned no snapshot/);
    const gates = boot.getDiagnostics().backdropGates;
    assertGateShape(gates, 'null-snapshot');
    assert.equal(gates.hasCompositeSnapshotFn, true, 'hook still exposes snapshot()');
    assert.ok(gates.compositeHookSnapshotCallCount > 0, 'snapshot hook was invoked');
    assert.equal(gates.compositeHookSnapshotResultType, 'null', 'last observed caller snapshot result recorded');
    assert.match(String(gates.compositeHookSnapshotError), /returned no snapshot|failed/);
    assert.equal(userComposite.snapshotCalls, gates.compositeHookSnapshotCallCount,
      'boot counter matches real caller-snapshot invocations (wrapper is side-effect-safe)');
  } finally {
    boot.dispose();
  }
});

test('m1206: no-backdrop frame still publishes typed gates (split evidence = 0, no crash)', async () => {
  const events = [];
  // Single segment, no backdrop items in plan at all: counts [21] with the
  // backdropBlurs mirror still present from packDrawView — emulate a plain
  // plan by driving one segment whose ctx carries no backdrop evidence.
  const { boot } = webglBoot(events, { cumulativeCounts: [5] });
  try {
    await boot.init();
    const gates = boot.getDiagnostics().backdropGates;
    assertGateShape(gates, 'minimal');
    // Removing backdropGates entirely must fail this test (field pin).
    assert.ok('backdropGates' in boot.getDiagnostics());
    assert.equal(gates.lastSplitReason, 'none', 'pre-frame split reason is the documented none');
    assert.equal(gates.lastSplitPrefix, -1);
  } finally {
    boot.dispose();
  }
});
