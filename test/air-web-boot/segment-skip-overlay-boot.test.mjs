// M971 (M957 sheep parity) modernized for SEGLOCAL slice-local segments:
// each drawPlan call carries ONLY its own items (count === items.length ===
// packed instance count), so a later segment never replays the lead painted by
// an earlier segment.
//
// The historical M971 fixtures fed cumulative replay inputs (segment 1 carried
// the full 224-item array and the boot wrapper sliced off [0..3)). Under the
// slice-local runtime contract segment 0 (3 buffered: item 0 body bg, item 1
// veil, item 2 `section#menu.screen` overlay rgba(5,14,12,.38)) paints the
// overlay once in its suffix above the scene drain, and segment 1 carries only
// items [3..224). These tests pin on the real `createAirGameBoot` wrapper:
// item 2 is drawn EXACTLY ONCE across both segments, items [3..) paint once on
// segment 1, the M933 crossy shape (190 / 337) keeps every foreground item
// while its segment-0 lead [0..190) is never replayed, and a fresh tick with a
// new plan starts clean (no cross-tick carry-over).

import test from 'node:test';
import assert from 'node:assert/strict';


import { collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP_RECT = [0, 0, 640, 360];

// Sheep-like plan: [body bg][veil a=0][.menu-screen overlay a=.38][...ui...].
// Prefix (root + veil sweep) = 2; the overlay at index 2 is the first
// translucent above-insert item — exactly the [prefix..seg0Buffered) window.
function sheepItems(doc, count = 224) {
  const rootIds = [...collectRootNodeIds(doc)];
  const items = [];
  for (let i = 0; i < count; i += 1) {
    if (i === 0) items.push({ nodeId: rootIds[1], label: 'body-bg', role: 'background', rect: VP_RECT, color: [0.57, 0.52, 0.38, 1] });
    else if (i === 1) items.push({ nodeId: rootIds[1], label: 'veil0', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] });
    else if (i === 2) items.push({ nodeId: 900, label: 'menu-overlay', role: 'gradient', rect: VP_RECT, color: [5 / 255, 14 / 255, 12 / 255, 0.38] });
    else items.push({ nodeId: 1000 + i, label: `ui${i}`, role: 'glyph', rect: [20, 20, 30, 20] });
  }
  return items;
}

// Crossy-like plan (mirrors the M933 fixture head): below-insert prefix is
// the two root paints; everything from index 2 up is foreground UI.
function crossyItems(doc, count = 337) {
  const rootIds = [...collectRootNodeIds(doc)];
  const items = [];
  for (let i = 0; i < count; i += 1) {
    if (i === 0) items.push({ nodeId: rootIds[0], label: 'html-bg', role: 'background', rect: VP_RECT, color: [0.49, 0.80, 0.95, 1] });
    else if (i === 1) items.push({ nodeId: rootIds[1], label: 'body-bg', role: 'background', rect: VP_RECT, color: [0.49, 0.80, 0.95, 1] });
    else if (i === 2) items.push({ nodeId: 1013, label: 'vignette', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0.08] });
    else if (i === 3) items.push({ nodeId: 1013, label: 'grad0', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] });
    else if (i === 4) items.push({ nodeId: 1452, label: 'menu-grad', role: 'gradient', rect: [100, 80, 440, 300], color: [0, 0, 0, 0.38] });
    else items.push({ nodeId: 1600 + i, label: `ui${i}`, role: 'glyph', rect: [20, 20, 30, 20] });
  }
  return items;
}

// Slice-local segment pack: the plan carries ONLY the segment's own items,
// count === items.length and a packed instance buffer of exactly that length.
function pack(items, { meta } = {}) {
  const count = items.length;
  const instances = new Float32Array(count * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    const col = items[i].color;
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = Array.isArray(col) && typeof col[3] === 'number' ? col[3] : 1;
  }
  const plan = { items, instances, count, itemCount: items.length };
  if (meta) plan.meta = meta;
  return {
    plan,
    packed: { buffer: instances, instanceCount: count, strideFloats: INSTANCE_STRIDE_FLOATS },
  };
}

// Build slice-local segment views from a full item list using [start, end)
// ranges: every range gets its own item array (never the shared full array).
function sliceSegments(full, ranges) {
  return ranges.map(([start, end]) => {
    const items = full.slice(start, end);
    return pack(items, { meta: items });
  });
}

function glGameEvaluator(events) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => {
        events.push(`game@${ts}`);
      });
    },
  });
}

// Assembly whose renderFrame issues one drawPlan per [drawn, segmentIndex]
// pair from `frames(doc, ts)` (called per tick), recording drawn labels and
// the slice-local shape of every draw call.
function segmentAssembly(events, frames) {
  const instances = [];
  const draws = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() { events.push('beginFrame'); return renderer; },
      drawPlan(plan) {
        const labels = (plan.items || []).map((it) => it.label);
        events.push(`draw:${labels.join(',')}`);
        draws.push({
          labels,
          count: plan.count,
          itemCount: plan.itemCount,
          itemsLength: (plan.items || []).length,
          instancesLength: plan.instances ? plan.instances.length : -1,
        });
        return { drawCalls: 1, instanceCount: (plan.items || []).length };
      },
      endFrame() { events.push('endFrame'); },
      dispose() {},
    };
    const handle = {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm971',
            stats: {},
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
  createAssembly.draws = draws;
  return createAssembly;
}

function webglBoot(events, frames) {
  const envBundle = createFakeEnv();
  const factory = segmentAssembly(events, frames);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      deps: { createAssembly: factory },
    },
  });
  return { boot, factory };
}

function drawnLabels(events) {
  return events.filter((e) => e.startsWith('draw:')).map((e) => e.slice(5).split(',').filter(Boolean));
}

function labelCounts(draws) {
  const counts = new Map();
  for (const draw of draws) {
    for (const label of draw) counts.set(label, (counts.get(label) || 0) + 1);
  }
  return counts;
}

function assertSliceLocalDraws(factory, label) {
  for (const draw of factory.draws) {
    assert.equal(draw.count, draw.itemsLength, `${label}: count === items.length in every segment draw`);
    assert.equal(draw.itemCount, draw.itemsLength, `${label}: itemCount === items.length`);
    assert.equal(draw.instancesLength, draw.count * INSTANCE_STRIDE_FLOATS,
      `${label}: packed instances match the segment item count`);
  }
}

test('seg-skip-overlay: sheep segment 0 (3 items) + segment 1 (221 slice-local items) draws the overlay exactly once', async () => {
  const events = [];
  // Slice-local segments: segment 0 carries [0..3), segment 1 carries [3..224).
  const { boot, factory } = webglBoot(events, (doc) => {
    const full = sheepItems(doc, 224);
    const [seg0, seg1] = sliceSegments(full, [[0, 3], [3, 224]]);
    return [[seg0, 0], [seg1, 1]];
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'the single per-tick drain ran once, at the segment-0 split');
    const draws = drawnLabels(events);
    assert.equal(draws.length, 3, 'seg0 prefix + seg0 suffix + seg1 items');
    assert.deepEqual(draws[0], ['body-bg', 'veil0'], 'segment 0: below-insert prefix paints before the drain');
    assert.deepEqual(draws[1], ['menu-overlay'], 'segment 0 suffix: the overlay paints once, above the 3D pass');
    assert.equal(draws[2][0], 'ui3', 'segment 1 starts at its own first item (index 3), never replays the lead');
    assert.equal(draws[2].includes('menu-overlay'), false, 'segment 1 never repaints the overlay (M957 darker outer background)');
    assert.equal(draws[2].length, 221, 'items [3..224) all draw on segment 1');
    const counts = labelCounts(draws);
    assert.equal(counts.get('menu-overlay'), 1, 'overlay index 2 drawn EXACTLY ONCE across segment 0 + segment 1');
    assert.equal(counts.get('body-bg'), 1, 'root prefix drawn exactly once');
    assert.equal(counts.get('ui223'), 1, 'last foreground item still paints');
    const flat = draws.flat();
    assert.equal(flat.length, 224, 'every non-backdrop item drawn exactly once across segments');
    assert.equal(new Set(flat).size, 224, 'no item drawn twice (no lead replay, no lost item)');
    assertSliceLocalDraws(factory, 'sheep');
    assert.equal(factory.draws[0].itemsLength, 2, 'segment 0 prefix slice carries 2 items');
    assert.equal(factory.draws[1].itemsLength, 1, 'segment 0 suffix slice carries 1 item');
    assert.equal(factory.draws[2].itemsLength, 221, 'segment 1 carries only its own 221 items');
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt > events.indexOf('draw:body-bg,veil0'), 'game pass runs after the root prefix');
    assert.ok(gameAt < events.indexOf('draw:menu-overlay'), 'game pass runs before the overlay suffix');
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.segmentPrefixSkips, undefined, 'slice-local segments never record a cumulative prefix skip');
    assert.equal(diag.frames.segmentPrefixSkippedInstances, undefined, 'no already-drawn instances to skip');
  } finally {
    boot.dispose();
  }
});

test('seg-skip-overlay: crossy segment 0 (190 items) + segment 1 (147 slice-local items) keeps the foreground UI intact', async () => {
  const events = [];
  const { boot, factory } = webglBoot(events, (doc) => {
    const full = crossyItems(doc, 337);
    const [seg0, seg1] = sliceSegments(full, [[0, 190], [190, 337]]);
    return [[seg0, 0], [seg1, 1]];
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'exactly one drain for the whole tick');
    const draws = drawnLabels(events);
    assert.deepEqual(draws[0], ['html-bg', 'body-bg'], 'segment 0: root prefix before the drain');
    assert.equal(draws[1][0], 'vignette', 'segment 0 suffix starts above the scene');
    assert.equal(draws[1].length, 188, 'segment-local rest (190 - 2) paints in segment 0');
    assert.equal(draws[2][0], 'ui190', 'segment 1 starts at its own first item (index 190) — no double-drawn vignette/menu-grad');
    assert.equal(draws[2].length, 147, 'segment 1 carries only the tail [190..337)');
    assert.ok(draws[2].includes('ui336'), 'foreground HUD glyphs still paint on segment 1');
    const counts = labelCounts(draws);
    assert.equal(counts.get('vignette'), 1, 'vignette drawn exactly once (M933 backdrop stays out of the replay)');
    assert.equal(counts.get('menu-grad'), 1, 'menu gradient drawn exactly once');
    assert.equal(counts.get('body-bg'), 1, 'opaque body background never repaints over the scene');
    assert.equal(counts.get('ui336'), 1, 'tail foreground drawn exactly once');
    const flat = draws.flat();
    assert.equal(flat.length, 337, 'every item drawn exactly once across segments');
    assert.equal(new Set(flat).size, 337, 'no item drawn twice (no lead replay, no lost item)');
    assertSliceLocalDraws(factory, 'crossy');
    assert.equal(factory.draws[0].itemsLength, 2, 'segment 0 prefix slice carries 2 items');
    assert.equal(factory.draws[1].itemsLength, 188, 'segment 0 suffix slice carries 188 items');
    assert.equal(factory.draws[2].itemsLength, 147, 'segment 1 carries only its own 147 items');
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.segmentPrefixSkips, undefined, 'slice-local segments never record a cumulative prefix skip');
    assert.equal(diag.frames.segmentPrefixSkippedInstances, undefined, 'no already-drawn instances to skip');
  } finally {
    boot.dispose();
  }
});

test('seg-skip-overlay: segment 0 with foreign root ids drains before the plan, then segment 1 draws only its own items', async () => {
  const events = [];
  const { boot, factory } = webglBoot(events, (doc) => {
    const full = sheepItems(doc, 224);
    // The first two segment-0 items carry foreign node ids, so the scene-pass
    // graph finds no root prefix (insertion index 0): the game node runs before
    // any item and segment 0 draws its whole 3-item slice [0..3). Segment 1
    // carries only items [3..224) — the overlay is never repainted.
    const segmentZero = full.slice(0, 3).map((item, i) => (i < 2 ? { ...item, nodeId: 424242 + i } : item));
    const seg0 = pack(segmentZero, { meta: segmentZero });
    const tail = full.slice(3, 224);
    const seg1 = pack(tail, { meta: tail });
    return [[seg0, 0], [seg1, 1]];
  });
  try {
    await boot.init();
    events.length = 0;
    let result;
    assert.doesNotThrow(() => { result = boot.render(16); }, 'frame loop never throws on the foreign-id shape');
    assert.equal(result.rendered, true);
    const draws = drawnLabels(events);
    assert.equal(draws.length, 2, 'segment 0 slice + segment 1 items');
    assert.deepEqual(draws[0], ['body-bg', 'veil0', 'menu-overlay'], 'segment 0 draws its 3-item slice above the game');
    assert.equal(draws[1][0], 'ui3', 'segment 1 starts at its own first item (index 3)');
    assert.equal(draws[1].length, 221, 'items [3..224) draw');
    assert.equal(labelCounts(draws).get('menu-overlay'), 1, 'overlay drawn exactly once');
    assert.equal(draws.flat().length, 224, 'every item drawn exactly once across segments');
    assertSliceLocalDraws(factory, 'foreign');
    assert.equal(factory.draws[0].itemsLength, 3, 'segment 0 slice carries 3 items');
    assert.equal(factory.draws[1].itemsLength, 221, 'segment 1 carries only its own 221 items');
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt > events.indexOf('beginFrame'), 'game node runs inside the frame');
    assert.ok(gameAt < events.indexOf('draw:body-bg,veil0,menu-overlay'), 'insertion 0 places the game before every item');
  } finally {
    boot.dispose();
  }
});

test('seg-skip-overlay: a later segment with no segment-0 record this tick still splits at the scene-pass insertion', async () => {
  const events = [];
  const { boot } = webglBoot(events, (doc) => {
    const full = sheepItems(doc, 224);
    // No segment 0 at all this tick: the single slice-local segment (index 1)
    // carries the whole plan, so the unified scene-pass split runs on this
    // first draw of the frame (root prefix -> game -> suffix) and no prefix
    // skip is recorded.
    return [[pack(full, { meta: full }), 1]];
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    const draws = drawnLabels(events);
    assert.equal(draws.length, 2, 'scene-pass split prefix + suffix');
    assert.deepEqual(draws[0], ['body-bg', 'veil0'], 'root prefix paints before the game');
    assert.equal(draws[1][0], 'menu-overlay', 'suffix starts at the insertion index (2)');
    assert.equal(draws[1].length, 222, 'items [2..224) draw');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.segmentPrefixSkips, undefined, 'no later-segment skip when segment 1 consumed the drain');
    assert.equal(frames.segmentPrefixSkippedInstances, undefined, 'no skipped instances');
  } finally {
    boot.dispose();
  }
});

test('seg-skip-overlay: a fresh tick with a new plan never inherits the previous tick state', async () => {
  const events = [];
  const tickPlans = new Map();
  const { boot, factory } = webglBoot(events, (doc, ts) => {
    if (!tickPlans.has(ts)) tickPlans.set(ts, sheepItems(doc, 224));
    const full = tickPlans.get(ts);
    const [seg0, seg1] = sliceSegments(full, [[0, 3], [3, 224]]);
    return [[seg0, 0], [seg1, 1]];
  });
  try {
    await boot.init();
    events.length = 0;
    boot.render(16);
    let draws = drawnLabels(events);
    assert.equal(labelCounts(draws).get('menu-overlay'), 1, 'tick 1: overlay drawn once');
    assert.deepEqual(draws[0], ['body-bg', 'veil0'], 'tick 1: segment 0 prefix paints before the drain');
    assert.deepEqual(draws[1], ['menu-overlay'], 'tick 1: overlay paints once in segment 0 suffix');
    assert.equal(draws[2][0], 'ui3', 'tick 1: segment 1 draws its own items');
    assert.equal(draws[2].length, 221, 'tick 1: items [3..224) draw on segment 1');
    assert.equal(draws.flat().length, 224, 'tick 1: every item drawn exactly once');
    assert.equal(boot.getDiagnostics().frames.segmentPrefixSkips, undefined, 'tick 1: no cumulative prefix skip');
    events.length = 0;
    boot.render(32);
    draws = drawnLabels(events);
    assert.deepEqual(draws[0], ['body-bg', 'veil0'], 'tick 2: segment 0 prefix paints again (new frame, new plan)');
    assert.deepEqual(draws[1], ['menu-overlay'], 'tick 2: overlay paints again in segment 0 suffix');
    assert.equal(draws[2][0], 'ui3', 'tick 2: segment 1 draws its own items');
    assert.equal(draws[2].length, 221, 'tick 2: items [3..224) draw on segment 1');
    assert.equal(labelCounts(draws).get('menu-overlay'), 1, 'tick 2: overlay drawn exactly once within the tick');
    assert.equal(draws.flat().length, 224, 'tick 2: every item drawn exactly once');
    assert.equal(boot.getDiagnostics().frames.segmentPrefixSkips, undefined, 'tick 2: no cumulative prefix skip');
    assert.equal(boot.getDiagnostics().frames.segmentPrefixSkippedInstances, undefined, 'both ticks: no skipped instances');
    assertSliceLocalDraws(factory, 'fresh-tick');
  } finally {
    boot.dispose();
  }
});
