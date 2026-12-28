// M971 (M957 sheep parity): later cumulative segments must skip ALL of
// segment 0's emitted lead, not only the below-insert root prefix.
//
// M933 fixed segment 0's backdrop-over-scene repaint by splitting segment 0
// against its buffered space and skipping only the root prefix on later
// segments. That left [prefix..seg0Buffered) double-drawn whenever segment
// 0's post-drain suffix was non-empty: sheep's segment 0 (3 buffered:
// item 0 body bg, item 1 veil, item 2 `section#menu.screen` overlay
// rgba(5,14,12,.38)) painted the overlay once in its suffix [2..3), and
// segment 1's cumulative slice [2..224) painted it AGAIN — darkening the
// outer 3D background from #918561 to #5b5840 (145*0.62+5*0.38=91.8, exact
// pixel match proven by the M957 survey). These tests pin the M971 rule on
// the real `createAirGameBoot` wrapper: item 2 is drawn EXACTLY ONCE across
// both segments, items [3..) still paint on segment 1, and the M933 crossy
// shape (190 buffered / 337 cumulative) keeps every foreground item while
// its segment-0 lead [0..190) is never replayed. A fresh tick with a new
// plan must fall back to the M933 prefix (no cross-tick skip carry-over).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';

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

function pack(items, count, { meta } = {}) {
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
// pair from `frames(doc, ts)` (called per tick), recording drawn labels.
function segmentAssembly(events, frames) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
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

test('seg-skip-overlay: sheep segment 0 (3 buffered) + segment 1 (224 cumulative) draws the overlay exactly once', async () => {
  const events = [];
  // One shared item array per tick (the runtime's cumulative replay carries
  // the SAME full plan items on every segment draw input).
  const { boot } = webglBoot(events, (doc) => {
    const full = sheepItems(doc, 224);
    return [
      [pack(full, 3, { meta: full.slice(0, 3) }), 0],
      [pack(full, 224), 1],
    ];
  });
  try {
    await boot.init();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'the single per-tick drain ran once, at the segment-0 split');
    const draws = drawnLabels(events);
    assert.equal(draws.length, 3, 'seg0 prefix + seg0 suffix + seg1 suffix');
    assert.deepEqual(draws[0], ['body-bg', 'veil0'], 'segment 0: below-insert prefix paints before the drain');
    assert.deepEqual(draws[1], ['menu-overlay'], 'segment 0 suffix: the overlay paints once, above the 3D pass');
    assert.equal(draws[2][0], 'ui3', 'segment 1 skips the whole segment-0 lead [0..3), not just the prefix');
    assert.equal(draws[2].includes('menu-overlay'), false, 'segment 1 never repaints the overlay (M957 darker outer background)');
    assert.equal(draws[2].length, 221, 'items [3..224) still draw on segment 1');
    const counts = labelCounts(draws);
    assert.equal(counts.get('menu-overlay'), 1, 'overlay index 2 drawn EXACTLY ONCE across segment 0 + segment 1');
    assert.equal(counts.get('body-bg'), 1, 'root prefix drawn exactly once');
    assert.equal(counts.get('ui223'), 1, 'last foreground item still paints');
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt > events.indexOf('draw:body-bg,veil0'), 'game pass runs after the root prefix');
    assert.ok(gameAt < events.indexOf('draw:menu-overlay'), 'game pass runs before the overlay suffix');
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.segmentPrefixSkips, 1, 'one later-segment skip recorded');
    assert.equal(diag.frames.segmentPrefixSkippedInstances, 3, 'three already-drawn instances skipped (M971), not the two-item prefix');
  } finally {
    boot.dispose();
  }
});

test('seg-skip-overlay: crossy segment 0 (190 buffered) + segment 1 (337 cumulative) skips the drawn lead, foreground UI intact', async () => {
  const events = [];
  const { boot } = webglBoot(events, (doc) => {
    const full = crossyItems(doc, 337);
    return [
      [pack(full, 190, { meta: full.slice(0, 190) }), 0],
      [pack(full, 337), 1],
    ];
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
    assert.equal(draws[1].length, 188, 'segment-local buffered rest (190 - 2) paints in segment 0');
    assert.equal(draws[2][0], 'ui190', 'segment 1 skips the entire segment-0 lead [0..190) — no double-drawn vignette/menu-grad');
    assert.equal(draws[2].length, 147, 'only the not-yet-drawn tail [190..337) paints on segment 1');
    assert.ok(draws[2].includes('ui336'), 'foreground HUD glyphs still paint on segment 1');
    const counts = labelCounts(draws);
    assert.equal(counts.get('vignette'), 1, 'vignette drawn exactly once (M933 backdrop stays out of the replay)');
    assert.equal(counts.get('menu-grad'), 1, 'menu gradient drawn exactly once');
    assert.equal(counts.get('body-bg'), 1, 'opaque body background never repaints over the scene');
    assert.equal(counts.get('ui336'), 1, 'tail foreground drawn exactly once');
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.segmentPrefixSkips, 1, 'one later-segment skip recorded');
    assert.equal(diag.frames.segmentPrefixSkippedInstances, 190, 'the full segment-0 buffered lead is skipped');
  } finally {
    boot.dispose();
  }
});

test('seg-skip-overlay: segment 0 with foreign root ids drains before the plan, then segment 1 continues from the emitted lead', async () => {
  const events = [];
  const { boot } = webglBoot(events, (doc) => {
    const full = sheepItems(doc, 224);
    // The first two items carry foreign node ids, so the scene-pass graph finds
    // no root prefix (insertion index 0): the game node runs before any item and
    // segment 0 emits its entire buffered slice [0..3). Segment 1 must continue
    // at the emitted lead [3..224) without repainting the overlay.
    const foreign = full.map((item, i) => (i < 2 ? { ...item, nodeId: 424242 + i } : item));
    return [
      [pack(foreign, 3, { meta: foreign.slice(0, 3) }), 0],
      [pack(foreign, 224), 1],
    ];
  });
  try {
    await boot.init();
    events.length = 0;
    let result;
    assert.doesNotThrow(() => { result = boot.render(16); }, 'frame loop never throws on the foreign-id shape');
    assert.equal(result.rendered, true);
    const draws = drawnLabels(events);
    assert.equal(draws.length, 2, 'segment 0 buffered slice + segment 1 tail');
    assert.deepEqual(draws[0], ['body-bg', 'veil0', 'menu-overlay'], 'segment 0 draws its buffered slice [0..3) above the game');
    assert.equal(draws[1][0], 'ui3', 'segment 1 continues at the emitted lead [3..224)');
    assert.equal(draws[1].length, 221, 'items [3..224) draw');
    assert.equal(labelCounts(draws).get('menu-overlay'), 1, 'overlay drawn exactly once');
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
    // No segment 0 at all this tick: the segment-1 draw is the first draw of the
    // frame, so the unified scene-pass split runs here (root prefix -> game ->
    // suffix) and no prefix skip is recorded.
    return [[pack(full, 224), 1]];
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

test('seg-skip-overlay: a fresh tick with a new plan never inherits the previous tick skip', async () => {
  const events = [];
  const tickPlans = new Map();
  const { boot } = webglBoot(events, (doc, ts) => {
    if (!tickPlans.has(ts)) tickPlans.set(ts, sheepItems(doc, 224));
    const full = tickPlans.get(ts);
    return [
      [pack(full, 3, { meta: full.slice(0, 3) }), 0],
      [pack(full, 224), 1],
    ];
  });
  try {
    await boot.init();
    events.length = 0;
    boot.render(16);
    let draws = drawnLabels(events);
    assert.equal(labelCounts(draws).get('menu-overlay'), 1, 'tick 1: overlay drawn once');
    assert.equal(boot.getDiagnostics().frames.segmentPrefixSkippedInstances, 3, 'tick 1 skipped the 3-item lead');
    events.length = 0;
    boot.render(32);
    draws = drawnLabels(events);
    assert.deepEqual(draws[0], ['body-bg', 'veil0'], 'tick 2: segment 0 prefix paints again (new frame, new plan)');
    assert.deepEqual(draws[1], ['menu-overlay'], 'tick 2: overlay paints again in segment 0 suffix');
    assert.equal(draws[2][0], 'ui3', 'tick 2: segment 1 skips its own tick lead, computed fresh');
    assert.equal(labelCounts(draws).get('menu-overlay'), 1, 'tick 2: overlay drawn exactly once within the tick');
    assert.equal(boot.getDiagnostics().frames.segmentPrefixSkippedInstances, 6, 'both ticks recorded their 3-item skips');
  } finally {
    boot.dispose();
  }
});
