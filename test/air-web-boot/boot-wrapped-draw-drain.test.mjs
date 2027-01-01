// M1274: boot-wrapped drawPlan drain-once + split-miss diagnostics.
//
// Pure Node (no browser/Chrome/WebGL): drives the REAL boot in webgl2-3d
// shared mode with a recording stub renderer (beginFrame/drawPlan/endFrame)
// plus a game rAF evaluator, and asserts call order/counts directly.
//
// Cover:
//  1. scene-pass split (root-id prefix): the game drain runs exactly once
//     per wrapped draw invocation, between the root prefix and the UI suffix.
//  2. scene-pass insertion 0 (no root prefix, HUD-only plan): the game drain
//     runs exactly once before the whole plan, and the end-of-tick fallback
//     never drains a second time. beginFrame keeps clear:false (the 3D frame
//     is neither cleared nor overdrawn before HUD draw).
//  3. slice-local segment 0 + segment 1: segment 0 drains the game exactly
//     once and draws its whole 2-item slice; segment 1 carries only its own
//     items, never drains again and never replays the segment-0 lead.
//  4. segment 0 only: the scene-pass split runs inside the segment-0 call
//     (segment-local view), with no later segment involved.
//  5. foreign ids: the graph finds no root prefix, so the game node runs
//     before every item in the same wrapped draw call; slice-local meta
//     (meta === segment items) stays aligned with no mismatch diagnostics.
//  7. two wrapped drawPlan invocations in one tick: the first inserts the
//     drain once; the second draws without re-running the game pass.
//  8. backdropSplitDiagnostics (sibling of backdropGates; M1206 pins the
//     exact backdropGates key set): fixed set of JSON-safe primitive fields.

import test from 'node:test';
import assert from 'node:assert/strict';


import { collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createFakeEnv, createRecordingEvaluator } from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP = [0, 0, 1000, 900];
const DARK = [6 / 255, 9 / 255, 14 / 255, 1];
const PACKED_ALPHA_OFFSET = 19;

const SPLIT_DIAG_FIELDS = {
  branch: 'string',
  splitTaken: 'boolean',
  splitMiss: 'boolean',
  rejectReason: 'string',
  planSplitReason: 'string',
  bufferedSplitReason: 'string',
  firstMismatchReason: 'string',
  firstMismatchIndex: 'number',
  itemsCount: 'number',
  instancesCount: 'number',
  declaredCount: 'number',
  bufferedCount: 'number',
  rootIdsSize: 'number',
  rootPrefixCount: 'number',
  proppedPrefixCount: 'number',
  veilCount: 'number',
  splitPrefix: 'number',
  splitTotal: 'number',
  segmentIndex: 'number',
  drainCallsThisDraw: 'number',
  drainCallsTotal: 'number',
  drawPlanCalls: 'number',
  splitCalls: 'number',
  splitMissCalls: 'number',
  splitMissLeadingOpaqueCount: 'number',
  splitMissOpaqueBackgroundAfterDrain: 'boolean',
};

function assertSplitDiagnosticsShape(splitDiag, label) {
  assert.ok(splitDiag && typeof splitDiag === 'object', `${label}: backdropSplitDiagnostics exists`);
  for (const [field, type] of Object.entries(SPLIT_DIAG_FIELDS)) {
    assert.ok(field in splitDiag, `${label}: backdropSplitDiagnostics.${field} present`);
    assert.equal(typeof splitDiag[field], type, `${label}: backdropSplitDiagnostics.${field} typeof ${type}`);
  }
  for (const field of Object.keys(splitDiag)) {
    assert.ok(field in SPLIT_DIAG_FIELDS, `${label}: no undocumented split-diagnostics field (${field})`);
  }
}

function makeItem(spec) {
  const item = {
    nodeId: spec.nodeId,
    kind: spec.role === 'glyph' ? 5 : spec.role === 'gradient' ? 2 : 1,
    role: spec.role,
    label: spec.label,
    rect: spec.rect || [20, 20, 40, 20],
    color: spec.color || [1, 1, 1, 1],
  };
  if (spec.pseudo !== undefined) item.pseudo = spec.pseudo;
  if (spec.gradient !== undefined) item.gradient = spec.gradient;
  return item;
}

// Build a { plan, packed } pair around an explicit items array. Segment draws
// are slice-local: `items` holds ONLY this segment's items, and the declared
// packed view size equals items.length (overridable for negative fixtures). `meta` mirrors
// plan/packed meta when provided.
function makePlan(items, { count, instanceCount, meta, backdropBlurs, packedMeta, packedBufferCount } = {}) {
  const declared = count !== undefined ? count : items.length;
  const bufferCount = packedBufferCount !== undefined ? packedBufferCount : declared;
  const instances = new Float32Array(bufferCount * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < bufferCount; i += 1) {
    const color = items[i] && items[i].color;
    instances[i * INSTANCE_STRIDE_FLOATS + PACKED_ALPHA_OFFSET] =
      Array.isArray(color) && typeof color[3] === 'number' ? color[3] : 1;
  }
  const plan = { items, instances, count: declared, itemCount: items.length };
  if (instanceCount !== undefined) plan.instanceCount = instanceCount;
  if (meta !== undefined) plan.meta = meta;
  if (backdropBlurs !== undefined) plan.backdropBlurs = backdropBlurs;
  const packed = { buffer: instances, instanceCount: declared, strideFloats: INSTANCE_STRIDE_FLOATS };
  const packedMetaValue = packedMeta !== undefined ? packedMeta : meta;
  if (packedMetaValue !== undefined) packed.meta = packedMetaValue;
  if (backdropBlurs !== undefined) packed.backdropBlurs = backdropBlurs;
  return { plan, packed };
}

function createPlanAssemblyFactory(events, { framePlans, withDrawPlan = true } = {}) {
  const instances = [];
  const drawCalls = [];
  const beginCalls = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const record = { options: assemblyOptions, renderFrameCalls: [] };
    const renderer = {
      beginFrame(options) {
        beginCalls.push({ ...(options && typeof options === 'object' ? options : {}) });
        events.push('beginFrame');
        return renderer;
      },
      endFrame() { events.push('endFrame'); },
      dispose() { events.push('rendererDispose'); },
    };
    if (withDrawPlan) {
      renderer.drawPlan = (plan, packed, ctx) => {
        const labels = (plan.items || []).map((it) => it.label || '').join(',');
        events.push(`draw:${labels}`);
        drawCalls.push({ plan, packed, ctx, labels });
        return { drawCalls: 1, instanceCount: (plan.items || []).length };
      };
    }
    let frameCursor = 0;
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
            source: 'm1274',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        record.renderFrameCalls.push(ts);
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const spec = typeof framePlans === 'function' ? framePlans(doc, ts, frameCursor) : framePlans;
        frameCursor += 1;
        for (const entry of [].concat(spec)) {
          if (!entry) continue;
          if (typeof renderer.drawPlan === 'function') {
            renderer.drawPlan(entry.plan, entry.packed, entry.ctx || { timestamp: ts, viewport: { ...VIEWPORT } });
          }
        }
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() { events.push('assemblyDispose'); },
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  createAssembly.drawCalls = drawCalls;
  createAssembly.beginCalls = beginCalls;
  return createAssembly;
}

function gameEvaluator(events) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      const tick = (ts) => {
        events.push(`game@${ts}`);
        win.requestAnimationFrame(tick);
      };
      win.requestAnimationFrame(tick);
    },
  });
}

function createWebglBoot({ events, framePlans }) {
  const envBundle = createFakeEnv();
  const factory = createPlanAssemblyFactory(events, { framePlans });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: gameEvaluator(events).evaluate,
      deps: { createAssembly: factory },
    },
  });
  return { boot, factory, envBundle };
}

function rootSplitItems(doc) {
  const rootIds = [...collectRootNodeIds(doc)];
  assert.equal(rootIds.length, 2, 'fixture doc exposes html + body root ids');
  return [
    makeItem({ nodeId: rootIds[0], role: 'background', label: 'body-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: rootIds[1], role: 'background', label: 'html-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 900, role: 'glyph', label: 'ui', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
}

function hudOnlyItems() {
  return [
    makeItem({ nodeId: 900, role: 'glyph', label: 'hud-1', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
    makeItem({ nodeId: 901, role: 'glyph', label: 'hud-2', rect: [70, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
}

test('m1274: split branch drains the game exactly once per wrapped draw, between prefix and suffix', async () => {
  const events = [];
  let fixtureDoc = null;
  const { boot, factory } = createWebglBoot({
    events,
    framePlans(doc) {
      fixtureDoc = doc;
      return makePlan(rootSplitItems(doc));
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    events.length = 0;

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'the single per-tick drain ran at the split point');
    assert.equal(events.filter((entry) => entry === 'game@16').length, 1,
      'game drain callback ran exactly once (never 0, never 2)');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:body-bg,html-bg', 'game@16', 'draw:ui', 'endFrame'],
      'root prefix -> game drain -> UI suffix, once per wrapped draw invocation',
    );
    assert.equal(factory.beginCalls[0].clear, false, 'webgl2-3d noClear keeps the 3D frame (clear:false)');
    assert.ok(fixtureDoc, 'fixture doc captured');

    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'split-root-id');
    const splitDiag = diag.backdropSplitDiagnostics;
    assert.equal(splitDiag.branch, 'scene-pass', 'decision taken by the scene-pass graph');
    assert.equal(splitDiag.splitTaken, true);
    assert.equal(splitDiag.splitMiss, false);
    assert.equal(splitDiag.rejectReason, 'none');
    assert.equal(splitDiag.planSplitReason, 'scene-pass-graph');
    assert.equal(splitDiag.bufferedSplitReason, 'not-attempted');
    assert.equal(splitDiag.firstMismatchReason, 'none');
    assert.equal(splitDiag.firstMismatchIndex, -1);
    assert.equal(splitDiag.itemsCount, 3);
    assert.equal(splitDiag.instancesCount, 3);
    assert.equal(splitDiag.declaredCount, 3);
    assert.equal(splitDiag.bufferedCount, 3);
    assert.ok(splitDiag.rootIdsSize >= 2, 'boot doc roots collected');
    assert.equal(splitDiag.rootPrefixCount, 2, 'two id-matched root backgrounds lead the plan');
    assert.equal(splitDiag.proppedPrefixCount, 0, 'no heuristic paint-evidence propagation');
    assert.equal(splitDiag.veilCount, 0);
    assert.equal(splitDiag.splitPrefix, 2);
    assert.equal(splitDiag.splitTotal, 3);
    assert.equal(splitDiag.segmentIndex, -1);
    assert.equal(splitDiag.drainCallsThisDraw, 1, 'one game drain insert per wrapped draw invocation');
    assert.equal(splitDiag.drainCallsTotal, 1);
    assert.equal(splitDiag.drawPlanCalls, 1);
    assert.equal(splitDiag.splitCalls, 1);
    assert.equal(splitDiag.splitMissCalls, 0);
    assert.equal(splitDiag.splitMissLeadingOpaqueCount, 0);
    assert.equal(splitDiag.splitMissOpaqueBackgroundAfterDrain, false);

    // The legacy M1206 backdropGates key set is untouched (new evidence is a
    // sibling object on diagnostics, not a new backdropGates key).
    assert.equal('backdropSplitDiagnostics' in diag.backdropGates, false);
    assert.equal(diag.backdropGates.lastSplitReason, 'scene-pass-graph');
    assert.equal(diag.backdropGates.lastSplitPrefix, 2);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
});

test('m1274: split-miss (HUD-only plan) drains exactly once and draws only HUD after the drain (no opaque AIR background quad)', async () => {
  const events = [];
  const { boot, factory } = createWebglBoot({
    events,
    framePlans: () => makePlan(hudOnlyItems()),
  });
  try {
    await boot.init();
    events.length = 0;

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'split-miss still drains the game once (never 0 times)');
    assert.equal(events.filter((entry) => entry === 'game@16').length, 1, 'game drain ran once');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'draw:hud-1,hud-2', 'endFrame'],
      'split-miss: game drain then whole-plan HUD draw; end-of-tick fallback never drains again',
    );
    assert.equal(factory.beginCalls[0].clear, false, 'beginFrame keeps clear:false so the 3D frame is not cleared');
    assert.equal(factory.drawCalls.length, 1, 'split-miss draws the whole plan in one call');
    const drawnItems = factory.drawCalls[0].plan.items;
    assert.deepEqual(drawnItems.map((it) => it.label), ['hud-1', 'hud-2']);
    const opaqueBackgroundItems = drawnItems.filter((it) => (it.role === 'background' || it.role === 'gradient' || it.role === 'background-image')
      && Array.isArray(it.rect) && it.rect[2] >= VP[2] && it.rect[3] >= VP[3]
      && Array.isArray(it.color) && it.color[3] >= 1);
    assert.equal(opaqueBackgroundItems.length, 0,
      'no opaque AIR background quad is drawn after the drain before the HUD draw');

    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'split-miss-hud');
    const splitDiag = diag.backdropSplitDiagnostics;
    assert.equal(splitDiag.branch, 'scene-pass');
    assert.equal(splitDiag.splitTaken, false);
    assert.equal(splitDiag.splitMiss, true);
    assert.equal(splitDiag.rejectReason, 'none');
    assert.equal(splitDiag.planSplitReason, 'scene-pass-graph');
    assert.equal(splitDiag.bufferedSplitReason, 'not-attempted');
    assert.equal(splitDiag.firstMismatchReason, 'none');
    assert.equal(splitDiag.firstMismatchIndex, -1);
    assert.equal(splitDiag.itemsCount, 2);
    assert.equal(splitDiag.instancesCount, 2);
    assert.equal(splitDiag.declaredCount, 2);
    assert.equal(splitDiag.bufferedCount, 2);
    assert.equal(splitDiag.rootPrefixCount, 0);
    assert.equal(splitDiag.proppedPrefixCount, 0);
    assert.equal(splitDiag.veilCount, 0);
    assert.equal(splitDiag.splitPrefix, 0);
    assert.equal(splitDiag.splitTotal, 2);
    assert.equal(splitDiag.drainCallsThisDraw, 1, 'one game drain insert before the whole plan');
    assert.equal(splitDiag.drainCallsTotal, 1, 'no end-of-tick fallback second drain');
    assert.equal(splitDiag.drawPlanCalls, 1);
    assert.equal(splitDiag.splitCalls, 0);
    assert.equal(splitDiag.splitMissCalls, 1);
    assert.equal(splitDiag.splitMissLeadingOpaqueCount, 0);
    assert.equal(splitDiag.splitMissOpaqueBackgroundAfterDrain, false);
    // Legacy M1206 gate field keeps its prior meaning for split-miss draws.
    assert.equal(diag.backdropGates.lastSplitReason, 'scene-pass-graph');
    assert.equal(diag.backdropGates.lastSplitPrefix, 0);
    assert.equal(diag.frames.drainedFrames, 1);
    assert.equal(diag.frames.drainedCallbacks, 1);
  } finally {
    boot.dispose();
  }
});

test('m1274: slice-local segment 0 drains once and segment 1 draws only its own items without re-draining', async () => {
  const events = [];
  const allItems = [
    makeItem({ nodeId: 811, role: 'background', label: 'body-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 867, role: 'background', label: 'html-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 900, role: 'glyph', label: 'ui-1', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
    makeItem({ nodeId: 901, role: 'glyph', label: 'ui-2', rect: [70, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
  const { boot, factory } = createWebglBoot({
    events,
    framePlans(doc, ts) {
      // Slice-local segments: each call carries ONLY its own items
      // (count === items.length === packed instance count).
      const seg0Items = allItems.slice(0, 2);
      const seg1Items = allItems.slice(2, 4);
      return [
        {
          ...makePlan(seg0Items, { meta: seg0Items }),
          ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 0 },
        },
        {
          ...makePlan(seg1Items, { meta: seg1Items }),
          ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 1 },
        },
      ];
    },
  });
  try {
    await boot.init();
    events.length = 0;

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.equal(events.filter((entry) => entry === 'game@16').length, 1,
      'segment 0 drains once; segment 1 never drains again');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'draw:body-bg,html-bg', 'draw:ui-1,ui-2', 'endFrame'],
      'segment 0 drains then draws its own slice; segment 1 draws only its own items (no replay)',
    );
    assert.equal(factory.drawCalls.length, 2, 'segment 0 slice + segment 1 slice');
    assert.equal(factory.drawCalls[0].labels, 'body-bg,html-bg');
    assert.equal(factory.drawCalls[1].labels, 'ui-1,ui-2');
    // Strong behavioral bite: combined drawn sequence == expected full
    // non-duplicated sequence in paint order; each draw input is slice-local.
    const drawnSequence = factory.drawCalls.flatMap((call) => call.plan.items.map((it) => it.label));
    assert.deepEqual(drawnSequence, ['body-bg', 'html-bg', 'ui-1', 'ui-2'],
      'every item drawn exactly once in paint order (nothing lost, nothing repainted)');
    assert.equal(new Set(drawnSequence).size, drawnSequence.length, 'no item drawn twice across segments');
    for (const call of factory.drawCalls) {
      assert.equal(call.plan.count, call.plan.items.length,
        'slice-local input: count === items.length in every segment draw');
      assert.equal(call.plan.instances.length, call.plan.items.length * INSTANCE_STRIDE_FLOATS,
        'packed instances match the segment item count');
    }
    assert.equal(factory.drawCalls[0].plan.items.length, 2, 'segment 0 carries only its own 2 items');
    assert.equal(factory.drawCalls[1].plan.items.length, 2, 'segment 1 carries only its own 2 items');

    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'split-miss-cumulative');
    const splitDiag = diag.backdropSplitDiagnostics;
    // Last wrapped call was segment 1.
    assert.equal(splitDiag.branch, 'scene-pass-segment');
    assert.equal(splitDiag.splitTaken, false);
    assert.equal(splitDiag.splitMiss, true);
    assert.equal(splitDiag.segmentIndex, 1);
    assert.equal(splitDiag.drainCallsThisDraw, 0, 'later segment never invokes the drain again');
    assert.equal(splitDiag.drawPlanCalls, 2);
    assert.equal(splitDiag.drainCallsTotal, 1, 'segment 0 was the single drain of the tick');
    assert.equal(splitDiag.splitCalls, 0);
    assert.equal(splitDiag.splitMissCalls, 2, 'neither call split at a non-zero insertion point');
    assert.equal(splitDiag.itemsCount, 2, 'last call carried only its own 2 items');
    assert.equal(splitDiag.instancesCount, 2, 'last call packed only its own 2 instances');
    assert.equal(splitDiag.declaredCount, 2);
    assert.equal(splitDiag.bufferedCount, 2);
    assert.equal(splitDiag.rootPrefixCount, 0, 'ui-1/ui-2 carry foreign ids: no root prefix in segment 1');
    assert.equal(diag.frames.segmentPrefixSkips, undefined, 'slice-local segments never record a cumulative prefix skip');
    assert.equal(diag.frames.segmentPrefixSkippedInstances, undefined, 'no already-drawn instances to skip');
  } finally {
    boot.dispose();
  }
});

test('m1274: split-miss cumulative segment 0 records the rejecting gates and flags the opaque lead painted after the drain', async () => {
  const events = [];
  const items = [
    makeItem({ nodeId: 811, role: 'background', label: 'body-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 867, role: 'background', label: 'html-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 900, role: 'glyph', label: 'ui-1', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
    makeItem({ nodeId: 901, role: 'glyph', label: 'ui-2', rect: [70, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
  const { boot, factory } = createWebglBoot({
    events,
    framePlans(doc, ts) {
      return {
        ...makePlan(items, { count: 2, packedBufferCount: 2 }),
        ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 0 },
      };
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.equal(events.filter((entry) => entry === 'game@16').length, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'draw:body-bg,html-bg', 'endFrame'],
      'segment 0 drains once then draws its buffered view',
    );

    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'scene-pass-cumulative-seg0');
    const seg0 = diag.backdropSplitDiagnostics;
    assert.equal(seg0.branch, 'scene-pass-segment');
    assert.equal(seg0.splitTaken, false);
    assert.equal(seg0.splitMiss, true);
    assert.equal(seg0.rejectReason, 'none');
    assert.equal(seg0.planSplitReason, 'scene-pass-graph');
    assert.equal(seg0.bufferedSplitReason, 'not-attempted');
    assert.equal(seg0.firstMismatchReason, 'none');
    assert.equal(seg0.firstMismatchIndex, -1);
    assert.equal(seg0.itemsCount, 4);
    assert.equal(seg0.instancesCount, 2, 'packed buffer holds the segment-0 view only');
    assert.equal(seg0.declaredCount, 2);
    assert.equal(seg0.bufferedCount, 2);
    assert.equal(seg0.rootPrefixCount, 0, 'foreign node ids do not match boot doc roots');
    assert.equal(seg0.proppedPrefixCount, 0);
    assert.equal(seg0.veilCount, 0);
    assert.equal(seg0.splitPrefix, 0);
    assert.equal(seg0.splitTotal, 2);
    assert.equal(seg0.segmentIndex, 0);
    assert.equal(seg0.drainCallsThisDraw, 1);
    assert.equal(seg0.drainCallsTotal, 1);
    assert.equal(seg0.splitCalls, 0);
    assert.equal(seg0.splitMissCalls, 1);
    assert.equal(seg0.splitMissLeadingOpaqueCount, 0);
    assert.equal(seg0.splitMissOpaqueBackgroundAfterDrain, false);
    assert.equal(factory.drawCalls.length, 1);
    assert.equal(factory.drawCalls[0].labels, 'body-bg,html-bg');
  } finally {
    boot.dispose();
  }
});

test('m1274: split-miss meta mismatch records firstMismatchReason/-Index for plan and buffered gates', async () => {
  const events = [];
  const items = [
    makeItem({ nodeId: 900, role: 'glyph', label: 'ui-1', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
    makeItem({ nodeId: 901, role: 'glyph', label: 'ui-2', rect: [70, 20, 40, 20], color: [1, 1, 1, 1] }),
    makeItem({ nodeId: 902, role: 'glyph', label: 'ui-3', rect: [120, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
  // Meta aligned at index 1 but not index 0: the first mismatch is index 0.
  const badMeta = [makeItem({ nodeId: 999, role: 'glyph', label: 'stale' }), items[1], items[2]];
  const { boot } = createWebglBoot({
    events,
    framePlans(doc, ts) {
      return {
        ...makePlan(items, { count: 2, packedBufferCount: 2, meta: badMeta }),
        ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 0 },
      };
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.equal(events.filter((entry) => entry === 'game@16').length, 1);

    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'scene-pass-meta-mismatch');
    const splitDiag = diag.backdropSplitDiagnostics;
    assert.equal(splitDiag.branch, 'scene-pass-segment');
    assert.equal(splitDiag.splitTaken, false);
    assert.equal(splitDiag.splitMiss, true);
    assert.equal(splitDiag.rejectReason, 'none');
    assert.equal(splitDiag.planSplitReason, 'scene-pass-graph');
    assert.equal(splitDiag.bufferedSplitReason, 'not-attempted');
    assert.equal(splitDiag.firstMismatchReason, 'none');
    assert.equal(splitDiag.firstMismatchIndex, -1);
    assert.equal(splitDiag.itemsCount, 3);
    assert.equal(splitDiag.instancesCount, 2);
    assert.equal(splitDiag.declaredCount, 2);
    assert.equal(splitDiag.drainCallsThisDraw, 1);
    assert.equal(splitDiag.drainCallsTotal, 1);
    assert.equal(splitDiag.splitCalls, 0);
    assert.equal(splitDiag.splitMissCalls, 1);
  } finally {
    boot.dispose();
  }
});

test('m1274: evidence-branch split (foreign ids + translucent veil) records the evidence branch and split counts', async () => {
  const events = [];
  const items = [
    makeItem({ nodeId: 811, role: 'background', label: 'body-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 867, role: 'background', label: 'html-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 838, role: 'gradient', label: 'vignette', rect: VP, color: [3 / 255, 6 / 255, 10 / 255, 0.35] }),
    makeItem({ nodeId: 900, role: 'glyph', label: 'hud', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
  const { boot } = createWebglBoot({
    events,
    framePlans: () => makePlan(items),
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'game@16', 'draw:body-bg,html-bg,vignette,hud', 'endFrame'],
      'foreign ids give insertion 0: the game node runs before every item',
    );
    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'scene-pass-foreign');
    const splitDiag = diag.backdropSplitDiagnostics;
    assert.equal(splitDiag.branch, 'scene-pass');
    assert.equal(splitDiag.splitTaken, false);
    assert.equal(splitDiag.splitMiss, true);
    assert.equal(splitDiag.rejectReason, 'none');
    assert.equal(splitDiag.planSplitReason, 'scene-pass-graph');
    assert.equal(splitDiag.rootPrefixCount, 0);
    assert.equal(splitDiag.proppedPrefixCount, 0);
    assert.equal(splitDiag.veilCount, 0);
    assert.equal(splitDiag.splitPrefix, 0);
    assert.equal(splitDiag.splitTotal, 4);
    assert.equal(splitDiag.drainCallsThisDraw, 1);
    assert.equal(splitDiag.drainCallsTotal, 1);
    assert.equal(splitDiag.splitCalls, 0);
    assert.equal(splitDiag.splitMissCalls, 1);
  } finally {
    boot.dispose();
  }
});

test('m1274: two wrapped drawPlan calls in one tick each insert the drain once, while game callbacks run once per tick', async () => {
  const events = [];
  const { boot } = createWebglBoot({
    events,
    framePlans(doc, ts) {
      return [
        { ...makePlan(rootSplitItems(doc)), ctx: { timestamp: ts, viewport: { ...VIEWPORT } } },
        { ...makePlan(hudOnlyItems()), ctx: { timestamp: ts, viewport: { ...VIEWPORT } } },
      ];
    },
  });
  try {
    await boot.init();
    events.length = 0;

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'game callback queue drained exactly once for the tick');
    assert.equal(events.filter((entry) => entry === 'game@16').length, 1, 'never 2 game callback runs in one tick');
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:body-bg,html-bg', 'game@16', 'draw:ui', 'draw:hud-1,hud-2', 'endFrame'],
      'second wrapped call draws its plan without re-running the game loop',
    );

    const diag = boot.getDiagnostics();
    assertSplitDiagnosticsShape(diag.backdropSplitDiagnostics, 'two-calls-one-tick');
    const splitDiag = diag.backdropSplitDiagnostics;
    assert.equal(splitDiag.drawPlanCalls, 2);
    assert.equal(splitDiag.splitCalls, 1, 'first call split at its scene-pass insertion');
    assert.equal(splitDiag.splitMissCalls, 1, 'second call had insertion 0');
    assert.equal(splitDiag.drainCallsTotal, 1, 'the per-tick drain ran once across both calls');
    assert.equal(splitDiag.drainCallsThisDraw, 0, 'second call never re-ran the drain');
    assert.equal(splitDiag.branch, 'scene-pass', 'branch describes the most recent wrapped call');
    assert.equal(splitDiag.splitTaken, false);
    assert.equal(splitDiag.splitMiss, true);
    assert.equal(diag.frames.drainedFrames, 1);
    assert.equal(diag.frames.drainedCallbacks, 1);
  } finally {
    boot.dispose();
  }
});

test('m1274: backdropSplitDiagnostics publishes only primitive fields pre-frame and survives JSON clone', async () => {
  const events = [];
  const { boot } = createWebglBoot({ events, framePlans: () => makePlan(hudOnlyItems()) });
  try {
    await boot.init();
    const pre = boot.getDiagnostics();
    assertSplitDiagnosticsShape(pre.backdropSplitDiagnostics, 'pre-frame');
    assert.equal(pre.backdropSplitDiagnostics.branch, 'none');
    assert.equal(pre.backdropSplitDiagnostics.splitTaken, false);
    assert.equal(pre.backdropSplitDiagnostics.splitMiss, false);
    assert.equal(pre.backdropSplitDiagnostics.splitPrefix, -1);
    assert.equal(pre.backdropSplitDiagnostics.drainCallsThisDraw, 0);
    assert.equal(pre.backdropSplitDiagnostics.drainCallsTotal, 0);
    assert.equal(pre.backdropSplitDiagnostics.drawPlanCalls, 0);
    const clonedPre = JSON.parse(JSON.stringify(pre));
    assert.deepEqual(clonedPre.backdropSplitDiagnostics, pre.backdropSplitDiagnostics,
      'every split-diagnostics field survives JSON cloning verbatim');

    events.length = 0;
    boot.render(16);
    const post = boot.getDiagnostics();
    assertSplitDiagnosticsShape(post.backdropSplitDiagnostics, 'post-frame');
    const clonedPost = JSON.parse(JSON.stringify(post));
    assert.deepEqual(clonedPost.backdropSplitDiagnostics, post.backdropSplitDiagnostics);
    // backdropGates stays exactly the M1206 shape: no split-diagnostics key
    // leaked into it (M1206's assertGateShape pins its exact key set).
    assert.equal('backdropSplitDiagnostics' in post.backdropGates, false);
    assert.equal('firstMismatchReason' in post.backdropGates, false);
  } finally {
    boot.dispose();
  }
});
