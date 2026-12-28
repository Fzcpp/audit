// M1164: clash-shaped backdrop segmentation — gate1 (circular backdrop
// snapshot), gate2 (split placement), gate3 (cumulative replay).
//
// Live clash-royale plan head (M1151 Node dumps, battle state):
//   [0] body bg #06090e a=1 nodeId 811
//   [1] html/body bg #06090e a=1 nodeId 867
//   [2] vignette linear a=0.35 (item color) fullscreen
//   [3] vignette radial a=0 fullscreen
//   [4..] battle-side panels + 3 backdrop-blur items (blur10/blur8/blur8)
//
// The boot collects root ids from ITS document (ids 2/4); the plan's root
// paints carry assembly-parse ids (811/867). Three gates failed live:
//  1. boot compositeHook.snapshot() counted backdrop items through
//     collectBackdropBlurItems(plan) — which prefers plan.items and reads 0
//     on the DRAW VIEW (backdrop items excluded) even though the plan's
//     backdropBlurs mirror proves backdrop work. Segmentation never
//     engaged: compositeCalls=0, compositeBackdropRuns=0 over 58 frames.
//  2. bufferedSegmentSplit keyed only off id-matched root ids, so segment 0
//     of a cumulative replay took the drain-then-whole fallback and the
//     opaque propagated background painted OVER the 3D stage (the haze).
//  3. later segments replayed the segment-0 lead (ghost duplicates offset
//     by a segment height) because laterSegmentSkip's below-prefix was 0
//     on foreign ids.
//
// These tests pin the repaired gates with a clash-shaped fixture at the
// REAL boot wrapper (createAirGameBoot + recording renderer), plus unit
// pins on the pure helpers. The split contract (present-split.mjs header):
// root prefix -> drain -> suffix; the drain lands BEFORE the first
// translucent fullscreen veil, never painting the opaque root background
// over the stage.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  collectRootNodeIds,
  evidenceBelowPrefixCount,
  planCumulativeTailRange,
  planPresentSplit,
  rootBackgroundPrefixCount,
  rootProppedBackgroundPrefixCount,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createDrawRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP = [0, 0, 1000, 900];
const DARK = [6 / 255, 9 / 255, 14 / 255, 1]; // #06090e

function bdItem(id, blur) {
  return {
    nodeId: id, kind: 8, role: 'backdrop-blur', label: `bd${id}`,
    rect: [15, 18, 170, 56], color: [1, 1, 1, 1], blur, backdropBlur: blur,
  };
}

// Clash-shaped draw items (backdrop items excluded, like the real draw
// view): [body bg][html bg][vignette lin a=.35][vignette radial a=0]
// [shade lin a=.8][shade lin a=.94][enemy bg][clock bg][glyph x3]...
// Labels are unique per item so exactly-once is directly countable.
function clashDrawItems(count = 24) {
  const items = [];
  const push = (label, nodeId, role, rect, color) => items.push({ nodeId, kind: role === 'glyph' ? 5 : role === 'gradient' ? 2 : 1, role, label, rect, color });
  push('body-bg', 811, 'background', VP, DARK);
  push('html-bg', 867, 'background', VP, DARK);
  push('vignette-lin', 838, 'gradient', VP, [3 / 255, 6 / 255, 10 / 255, 0.35]);
  push('vignette-radial', 838, 'gradient', VP, [0, 0, 0, 0]);
  push('shade-a', 64, 'gradient', VP, [4 / 255, 7 / 255, 11 / 255, 0.8]);
  push('shade-b', 64, 'gradient', VP, [4 / 255, 7 / 255, 11 / 255, 0.94]);
  push('enemy-bg', 1428, 'background', [15, 18, 170, 56], [8 / 255, 13 / 255, 21 / 255, 0.88]);
  push('clock-bg', 1500, 'background', [405, 18, 190, 48], [13 / 255, 21 / 255, 33 / 255, 0.96]);
  for (let i = items.length; i < count; i += 1) {
    push(`ui${i}`, 1600 + i, 'glyph', [20, 20, 30, 20], [1, 1, 1, 1]);
  }
  return items;
}

function pack(items, count, { meta, backdropBlurs } = {}) {
  const instances = new Float32Array(count * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    const col = items[i].color;
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = Array.isArray(col) && typeof col[3] === 'number' ? col[3] : 1;
  }
  const plan = { items, instances, count, itemCount: items.length };
  if (meta) plan.meta = meta;
  if (backdropBlurs) plan.backdropBlurs = backdropBlurs;
  return {
    plan,
    packed: {
      buffer: instances, instanceCount: count, strideFloats: INSTANCE_STRIDE_FLOATS,
      ...(backdropBlurs ? { backdropBlurs } : {}),
      ...(meta ? { meta } : {}),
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

function segmentAssembly(events, frames) {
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
            source: 'm1164', stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        for (const [drawn, seg] of frames(doc, ts)) {
          renderer.drawPlan(drawn.plan, drawn.packed, { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: seg });
        }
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

function webglBoot(events, frames, { prePipeline } = {}) {
  const envBundle = createFakeEnv();
  const factory = segmentAssembly(events, frames);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      deps: { createAssembly: factory },
    },
  });
  if (prePipeline) boot.compositePipeline = prePipeline;
  return { boot, factory };
}

function drawnLabels(events) {
  return events.filter((e) => e.startsWith('draw:')).map((e) => e.slice(5).split(',').filter(Boolean));
}

function labelCounts(draws) {
  const counts = new Map();
  for (const draw of draws) for (const label of draw) counts.set(label, (counts.get(label) || 0) + 1);
  return counts;
}

// Cumulative segment buffers like the real runtime: segment k packs
// drawItems[0..cum[k]) and carries the segment's backdropBlurs mirror.
function clashFrames(counts) {
  return (doc) => {
    const full = clashDrawItems(24);
    const rootIds = [...collectRootNodeIds(doc)];
    void rootIds;
    return counts.map((n, seg) => {
      const bd = bdItem(94 + seg * 22, [10, 8, 8][seg] ?? 8);
      const backdropBlurs = [{ ...bd, itemIndex: 6 + seg * 3, bounds: bd.rect, radius: [0, 0, 0, 0], opacity: 1 }];
      const drawn = pack(full, n, { meta: full.slice(0, n), backdropBlurs });
      if (seg === 0) drawn.plan.count = n;
      return [drawn, seg];
    });
  };
}

// ---- pure-helper pins -----------------------------------------------------

test('m1164 gate2: clash lead splits after the opaque root run, before the vignette (foreign ids)', () => {
  const items = clashDrawItems(10);
  const { plan } = pack(items, items.length);
  const foreign = new Set([2, 4]); // boot-parse root ids; plan roots are 811/867
  assert.equal(rootBackgroundPrefixCount(items, foreign), 0, 'precondition: id prefix misses on foreign ids');
  assert.equal(rootProppedBackgroundPrefixCount(items, plan.instances), 2, 'two propagated opaque root paints are below-canvas');
  assert.deepEqual(
    planPresentSplit(plan, foreign),
    { prefix: 2, total: items.length },
    'drain lands after [body bg][html bg] and BEFORE the translucent vignette — root bg never paints over the stage',
  );
  assert.equal(evidenceBelowPrefixCount(items, plan.instances, foreign), 2);
  // Matching ids agree (legacy path unchanged).
  assert.deepEqual(
    planPresentSplit(plan, new Set([811, 867])),
    { prefix: 2, total: items.length },
    'id-matched path: same prefix, veil sweep stops at the translucent vignette',
  );
});

test('m1164 gate3: planCumulativeTailRange never re-emits the root run on foreign ids', () => {
  const items = clashDrawItems(10);
  const seg = pack(items, 8);
  const foreign = new Set([2, 4]);
  const tail = planCumulativeTailRange(seg.plan, foreign, 8);
  assert.deepEqual(tail, { start: 8, end: 8, buffered: 8 }, 'verified lead 8: nothing left to paint this segment');
  const tail0 = planCumulativeTailRange(seg.plan, foreign, 0);
  assert.equal(tail0.start, 2, 'unverified: below-insert evidence prefix (2) still guards the root run');
});

// ---- gate1: circular snapshot gate ---------------------------------------

test('m1164 gate1: hook.snapshot() forwards on backdropBlurs mirror evidence (draw-view items)', async () => {
  const events = [];
  const fakePipeline = {
    snapshotCalls: [], compositeCalls: [],
    snapshot(ctx, opts) { this.snapshotCalls.push([ctx, opts]); return { ok: true, present() {}, release() {} }; },
    composite(ctx) { this.compositeCalls.push(ctx); return { ok: true }; },
    dispose() {},
  };
  const { boot, factory } = webglBoot(events, () => [], { prePipeline: fakePipeline });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(typeof hook.snapshot, 'function', 'runtime hasCompositeSnapshot gate sees snapshot()');
    // Real draw-view shape: items exclude backdrop-blur items, the plan's
    // backdropBlurs mirror (full-plan indices) still carries them.
    const bdItems = [bdItem(94, 10), bdItem(116, 8), bdItem(131, 8)];
    const full = {
      items: [...bdItems, { nodeId: 1, role: 'glyph' }],
      boxes: [], textRuns: [],
      // Real buildRenderPlan mirror shape (no kind/role; blur + bounds).
      backdropBlurs: bdItems.map((it, i) => ({
        nodeId: it.nodeId, itemIndex: i, bounds: it.rect, rect: it.rect,
        radius: [0, 0, 0, 0], blur: it.blur, opacity: 1,
      })),
    };
    const drawView = createDrawRenderPlan(full);
    assert.equal(drawView.items.length, 1, 'precondition: draw view excludes all 3 backdrop items');
    assert.equal((drawView.backdropBlurs || []).length, 3, 'precondition: draw view keeps the 3-item backdropBlurs mirror');
    const ctx = {
      plan: drawView, packed: { instanceCount: 1 },
      viewport: { ...VIEWPORT }, timestamp: 16,
    };
    const snap = hook.snapshot(ctx, { throwOnError: true });
    assert.ok(snap && snap.ok === true, 'snapshot forwards on mirror evidence even with backdrop-less draw items');
    assert.equal(fakePipeline.snapshotCalls.length, 1);
    assert.equal(fakePipeline.snapshotCalls[0][0], ctx);
    // Post-draw composite() forwards too and counts a backdrop run.
    hook.composite(ctx);
    assert.equal(fakePipeline.compositeCalls.length, 1, 'composite() forwards on mirror evidence');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.compositeBackdropRuns, 1, 'compositeBackdropRuns > 0: the blur pass actually engages');
    assert.equal(frames.compositeCalls, 1);
    // Backdrop-less request still returns null (classic fallback intact).
    const plain = hook.snapshot({ plan: { items: [{ nodeId: 1, role: 'glyph' }], backdropBlurs: [] }, viewport: { ...VIEWPORT }, timestamp: 32 });
    assert.equal(plain, null, 'no backdrop evidence anywhere: segment-less snapshot stays null');
    assert.equal(fakePipeline.snapshotCalls.length, 1, 'no pipeline snapshot for backdrop-less requests');
  } finally {
    boot.dispose();
  }
});

// ---- gate2+gate3 through the real boot wrapper ----------------------------

test('m1164 gate2: segment 0 with buffered clash lead splits before the vignette; root bg never after drain', async () => {
  const events = [];
  const { boot } = webglBoot(events, clashFrames([5]));
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'single drain at the segment-0 split point');
    const draws = drawnLabels(events);
    assert.equal(draws.length, 2, 'prefix draw + buffered suffix draw');
    assert.deepEqual(draws[0], ['body-bg', 'html-bg'], 'only the opaque root run paints before the drain');
    assert.deepEqual(draws[1], ['vignette-lin', 'vignette-radial', 'shade-a'], 'suffix starts at the first veil item (above the stage) and stays inside the buffered lead');
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt > events.indexOf('draw:body-bg,html-bg'), 'drain after the root prefix');
    assert.ok(gameAt < events.indexOf('draw:vignette-lin,vignette-radial,shade-a'), 'drain before the veil suffix');
  } finally {
    boot.dispose();
  }
});

test('m1164 gate3: 4 cumulative segments draw every non-backdrop item EXACTLY ONCE (zero replay, zero drop)', async () => {
  const events = [];
  // Buffered pile-up like the real 3-backdrop clash frame: segment 0 packs
  // the lead through the first backdrop head (5 items), segments 1..3 pack
  // cumulative prefixes of the 24-item draw view.
  const { boot } = webglBoot(events, clashFrames([5, 9, 15, 24]));
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'exactly one drain for the whole segmented tick');
    const draws = drawnLabels(events);
    const counts = labelCounts(draws);
    const expected = clashDrawItems(24).map((i) => i.label);
    assert.equal(counts.size, expected.length, 'every draw-view item appears (zero dropped tail)');
    for (const label of expected) {
      assert.equal(counts.get(label), 1, `${label} drawn EXACTLY ONCE across all segments (zero replay)`);
    }
    const total = draws.reduce((n, d) => n + d.length, 0);
    assert.equal(total, expected.length, 'total drawn instances == non-backdrop plan item count');
    // Order preserved globally: concatenated draws == plan order.
    assert.deepEqual(draws.flat(), expected, 'paint order preserved across segment boundaries');
    // The opaque root run only ever paints in the very first draw (before
    // the drain); no later draw repaints it over the stage.
    const gameAt = events.indexOf('game@16');
    const afterDrain = events.slice(gameAt + 1).filter((e) => e.startsWith('draw:')).join(' ');
    assert.equal(afterDrain.includes('body-bg'), false, 'body-bg never repaints after the drain');
    assert.equal(afterDrain.includes('html-bg'), false, 'html-bg never repaints after the drain');
    const diag = boot.getDiagnostics();
    assert.ok(diag.frames.segmentPrefixSkips >= 1, 'later-segment skips recorded');
  } finally {
    boot.dispose();
  }
});

test('m1164 gate3: partial buffered segments (5/9/15) still exactly-once for the covered prefix', async () => {
  const events = [];
  const { boot } = webglBoot(events, clashFrames([5, 9, 15]));
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    const draws = drawnLabels(events);
    const counts = labelCounts(draws);
    const covered = clashDrawItems(24).slice(0, 15).map((i) => i.label);
    assert.equal(counts.size, covered.length, 'covered prefix fully present, nothing past the last buffered count');
    for (const label of covered) assert.equal(counts.get(label), 1, `${label} exactly once`);
    assert.deepEqual(draws.flat(), covered, 'order preserved; unpacked tail items never drawn');
  } finally {
    boot.dispose();
  }
});
