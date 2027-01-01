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
//
// SEGLOCAL: segments are slice-local — each drawPlan call carries ONLY its
// own items (count === items.length === packed instance count). The fixture
// mirrors the runtime planner boundary: the 4 draw items before the 3-head
// backdrop run close segment 0, the trailing 17 glyphs form segment 1.

import test from 'node:test';
import assert from 'node:assert/strict';


import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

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

// Slice-local segment view: carries ONLY the [start, end) slice of the
// non-backdrop draw items with count === items.length and a packed instance
// buffer of exactly that many instances. Backdrop-blur heads never enter
// `items`; the segment that owns the backdrop run mirrors it on
// plan.backdropBlurs with full-plan itemIndex values.
function packDrawSlice(drawItems, start, end, backdropBlurs) {
  const items = drawItems.slice(start, end);
  const count = items.length;
  const instances = new Float32Array(count * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    const col = items[i] && items[i].color;
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = Array.isArray(col) && typeof col[3] === 'number' ? col[3] : 1;
  }
  const plan = {
    items, instances, count, itemCount: items.length,
    meta: items, backdropBlurs,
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
// with slice-local clash segments and then runs the runtime's pre-draw
// snapshot for the segment that owns the backdrop run.
function clashAssembly(events, { segmentEnds = [4, 21], onSegment } = {}) {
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
        const drawItems = full.filter((it) => it.role !== 'backdrop-blur');
        const backdropEntries = full
          .map((it, idx) => (it.role === 'backdrop-blur' ? { ...it, itemIndex: idx } : null))
          .filter(Boolean);
        let start = 0;
        segmentEnds.forEach((end, seg) => {
          const ownsBackdrops = seg === 0;
          const drawn = packDrawSlice(drawItems, start, end, ownsBackdrops ? backdropEntries : []);
          start = end;
          renderer.drawPlan(drawn.plan, drawn.packed, { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: seg });
          if (ownsBackdrops) {
            // Runtime segmented path: snapshot at the backdrop's paint
            // position, then present with the segment ctx.
            const segCtx = {
              packed: drawn.packed, plan: drawn.plan, viewport: { ...VIEWPORT }, timestamp: ts,
              phase: 'pre-draw-snapshot', segmentIndex: seg,
              backdropItems: backdropEntries.map((b) => ({ itemIndex: b.itemIndex, item: b })),
              backdropBlurs: backdropEntries,
            };
            const hook = assemblyOptions.composite;
            const snap = hook.snapshot(segCtx, {});
            if (!snap || typeof snap !== 'object' || typeof snap.present !== 'function') {
              hook.composite(segCtx);
            }
          }
          if (typeof onSegment === 'function') onSegment(seg);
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
  const segGates = [];
  const fakePipeline = {
    snapshotCalls: [], compositeCalls: [],
    snapshot(ctx) { this.snapshotCalls.push(ctx); return { ok: true, present() {}, release() {} }; },
    composite(ctx) { this.compositeCalls.push(ctx); return { ok: true }; },
    dispose() {},
  };
  const { boot } = webglBoot(events, {
    segmentEnds: [4, 21],
    onSegment: () => segGates.push({ ...boot.getDiagnostics().backdropGates }),
  }, { prePipeline: fakePipeline });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    const diag = boot.getDiagnostics();
    const gates = diag.backdropGates;
    assertGateShape(gates, 'post-frame');
    assert.equal(segGates.length, 2, 'two slice-local segments drove the wrapper');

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

    // Segment 0 owns the 3 backdrop-blur heads (mirrored with full-plan
    // indices; never routed into draw items) and splits after the 2 opaque
    // root paints, before the translucent vignette.
    const seg0 = segGates[0];
    assert.equal(seg0.lastSegmentIndex, 0);
    assert.equal(seg0.runtimeSegmentsLastCount, 1);
    assert.equal(seg0.lastSegmentCount, 1);
    assert.equal(seg0.drawPlanItemsCount, 4, 'segment 0 carries only its own 4 draw items');
    assert.equal(seg0.fullPlanBackdropBlursLen, 3, 'segment 0 mirrors all 3 backdrop heads');
    assert.equal(seg0.drawViewBackdropItemCount, 3, 'draw view backdrop evidence > 0 via the segment mirror');
    assert.equal(seg0.lastSplitPrefix, 2, 'scene pass inserts the game node after [body bg][html bg], before the veil');
    assert.equal(seg0.lastSplitTotal, 4);
    assert.equal(seg0.lastSplitReason, 'scene-pass-graph', 'deterministic scene pass graph replaced the heuristics');
    assert.equal(seg0.lastSeg0SplitFired, true, 'segment 0 took the split path');
    assert.equal(seg0.lastSegmentMetaMatches, true, 'segment 0 meta identity verified (meta === segment items)');
    assert.equal(seg0.totalInstancesDrawnEstimate, 4, 'segment 0 painted exactly its own 4 instances');
    assert.equal(seg0.drawPlanCallsThisFrame, 1);

    // Final call: trailing UI-only segment, slice-local (17 glyphs, count ===
    // items.length === instance count); no split above the game node and no
    // cumulative skip bookkeeping.
    assert.equal(gates.lastSegmentIndex, 1);
    assert.equal(gates.runtimeSegmentsLastCount, 2, 'segments 0..1 seen');
    assert.equal(gates.lastSegmentCount, 2);
    assert.equal(gates.drawPlanItemsCount, 17, 'last segment carries only its own 17 draw items');
    assert.equal(gates.totalInstancesDrawnEstimate, 17, 'instances painted == this segment item count');
    assert.equal(gates.totalInstancesDrawnEstimate, gates.drawPlanItemsCount,
      'estimate mirrors the slice-local segment item count');
    assert.equal(gates.lastSplitPrefix, 0, 'trailing UI segment starts above the game node');
    assert.equal(gates.lastSplitTotal, 17);
    assert.ok(gates.lastSplitTotal > gates.lastSplitPrefix);
    assert.equal(gates.lastSplitReason, 'scene-pass-graph', 'deterministic scene pass graph replaced the heuristics');
    assert.equal(gates.fullPlanBackdropBlursLen, 0, 'trailing segment owns no backdrop run');
    assert.equal(gates.drawViewBackdropItemCount, 0);
    assert.ok(gates.rootIdsSize > 0, 'boot collected root ids');
    assert.equal(gates.rootProppedBackgroundPrefixCount, 0, 'no paint-evidence heuristics (scene pass graph only)');
    assert.equal(gates.lastLaterSegmentSkipStart, -1, 'slice-local segments never record a later-segment prefix skip');
    assert.equal(gates.lastLaterSegmentSkipEnd, -1);
    assert.equal(gates.lastSegmentMetaMatches, true, 'segment meta identity verified (meta === segment items)');
    assert.equal(gates.lastSeg0SplitFired, true, 'segment 0 took the split path');
    assert.equal(gates.seg0FullPlanItemsPresent, false, 'split segment 0 never records a full-plan replay');
    assert.equal(gates.drawPlanCallsThisFrame, 2, 'boot wrapper saw every segment drawPlan');

    // Behavior: every non-backdrop item is drawn exactly once across the
    // segments in paint order; backdrop heads never reach the draw items; the
    // game drain runs once, between the root prefix and the veil.
    const draws = events.filter((e) => e.startsWith('draw:')).map((e) => e.slice(5).split(',').filter(Boolean));
    const expected = ['body-bg', 'html-bg', 'vignette-lin', 'vignette-radial',
      ...Array.from({ length: 17 }, (_, i) => `ui${i}`)];
    assert.deepEqual(draws.flat(), expected,
      'combined segment draws == the full non-backdrop item sequence, each exactly once');
    assert.equal(new Set(draws.flat()).size, draws.flat().length, 'no item drawn twice');
    assert.equal(draws.flat().some((label) => label.startsWith('bd-')), false,
      'backdrop-blur items are never drawn as ordinary items');
    assert.equal(events.filter((e) => e === 'game@16').length, 1, 'game drain ran exactly once');
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt >= 0, 'game drain ran in the scene pass');
    assert.deepEqual(draws[0], ['body-bg', 'html-bg'], 'segment 0 split prefix: opaque root paints before the drain');
    assert.deepEqual(draws[1], ['vignette-lin', 'vignette-radial'], 'segment 0 suffix: veil paints above the game');
    assert.equal(draws[2].length, 17, 'segment 1 draws its own 17 glyph items');
    assert.equal(fakePipeline.snapshotCalls.length, 1, 'one pre-draw snapshot for the single backdrop run');
    assert.deepEqual(fakePipeline.snapshotCalls[0].backdropItems.map((b) => b.itemIndex), [4, 5, 6],
      'snapshot ctx carries the 3 backdrop heads at their full-plan positions');
    const bodyDrawIdx = events.findIndex((e) => e.startsWith('draw:') && e.includes('body-bg'));
    assert.ok(bodyDrawIdx >= 0, 'root background drawn');
    assert.ok(bodyDrawIdx < gameAt, 'drain after the root prefix');
    const afterDrain = events.slice(gameAt + 1).filter((e) => e.startsWith('draw:')).join(' ');
    assert.equal(afterDrain.includes('body-bg'), false, 'body-bg never repaints after the drain');
    assert.equal(afterDrain.includes('html-bg'), false, 'html-bg never repaints after the drain');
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
  const { boot } = webglBoot(events, { segmentEnds: [5] }, { userComposite });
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
  // Single slice-local segment, no backdrop evidence on the ctx: the frame is
  // only inspected pre-frame, so the gate field pins stay non-vacuous.
  const { boot } = webglBoot(events, { segmentEnds: [5] });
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
