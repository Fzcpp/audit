// M933 (M908 follow-up): crossy runtime backdrop segments vs boot present-split.
//
// air-runtime's M765 backdrop path draws one tick as cumulative-replay
// segments: every segment draw input carries the FULL plan items while the
// packed buffer grows cumulatively (segment 0: 190 packed / 337 items;
// segment 1: 337 packed / 337 items). planPresentSplit's declared-count
// guard rejects segment 0, so boot used to drain BEFORE the whole plan and
// segment 0's 190 instances (including the opaque propagated html/body
// backgrounds #7ecdf2) painted over the 3D pass; on segment 1 the split
// fired (337 == 337), the once-per-tick drain no-opped, and the 335-instance
// suffix repainted the opaque backdrop over the scene. These tests pin the
// boot fix: segment-0 split is decided against the buffered packed space
// (prefix paints, then the single drain, then the segment-local rest), later
// segments skip the whole segment-0 emitted lead (M971: the M933 prefix
// alone double-drew [prefix..seg0Buffered), proven by the M957 sheep
// survey), foreground UI still paints, and the boxhead single-prefix veil
// split is unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  collectRootNodeIds,
  planPresentSplit,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP_RECT = [0, 0, 640, 360];

// rect/color/role-bearing items mirroring the live crossy plan head:
// [html bg][body bg #7ecdf2][vignette grad a=.08][veil grad a=0]
// [menu grad a=.38][panel shadow][...ui glyphs...]
function crossyItems(doc, count = 337) {
  const rootIds = [...collectRootNodeIds(doc)];
  const items = [];
  for (let i = 0; i < count; i += 1) {
    if (i === 0) items.push({ nodeId: rootIds[0], label: 'html-bg', role: 'background', rect: VP_RECT, color: [0.49, 0.80, 0.95, 1] });
    else if (i === 1) items.push({ nodeId: rootIds[1], label: 'body-bg', role: 'background', rect: VP_RECT, color: [0.49, 0.80, 0.95, 1] });
    else if (i === 2) items.push({ nodeId: 1013, label: 'vignette', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0.08] });
    else if (i === 3) items.push({ nodeId: 1013, label: 'grad0', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] });
    else if (i === 4) items.push({ nodeId: 1452, label: 'menu-grad', role: 'gradient', rect: [100, 80, 440, 300], color: [0, 0, 0, 0.38] });
    else if (i === 5) items.push({ nodeId: 1454, label: 'panel-shadow', role: 'shadow', rect: [110, 90, 420, 280], color: [0, 0, 0, 0.3] });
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

function glGameEvaluator(events, { reregister = false } = {}) {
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

// Assembly whose renderFrame issues one drawPlan per [plan, segmentIndex]
// pair from `frames()` (called per tick), recording drawn labels per call.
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
            source: 'm933',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        for (const [drawn, seg] of frames(doc)) {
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

function webglBoot(events, frames, { evaluator } = {}) {
  const envBundle = createFakeEnv();
  const factory = segmentAssembly(events, frames);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: (evaluator || glGameEvaluator(events)).evaluate,
      deps: { createAssembly: factory },
    },
  });
  return { boot, factory };
}

function drawnLabels(events) {
  return events.filter((e) => e.startsWith('draw:')).map((e) => e.slice(5).split(',').filter(Boolean));
}

test('m-crossy-seg: segment 0 (190 buffered / 337 items) splits at the buffered prefix, drain lands after roots', async () => {
  const events = [];
  const items = crossyItems.length ? null : null; // placeholder replaced below (doc needed)
  void items;
  const { boot, factory } = webglBoot(events, (doc) => {
    const full = crossyItems(doc, 337);
    // Segment 0: cumulative pack of the first 190 items, meta = buffered slice.
    return [[pack(full, 190, { meta: full.slice(0, 190) }), 0]];
  });
  try {
    await boot.init();
    const doc = factory.instances[0].doc;
    const full = crossyItems(doc, 337);
    assert.equal(
      planPresentSplit(pack(full, 190).plan, collectRootNodeIds(doc)),
      null,
      'precondition: the declared-count guard rejects the segment-0 shape',
    );
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1, 'the single per-tick drain ran at the buffered split point');
    const draws = drawnLabels(events);
    assert.equal(draws.length, 2, 'prefix draw + segment-local suffix draw');
    assert.deepEqual(draws[0], ['html-bg', 'body-bg'], 'only the root prefix paints before the drain');
    assert.equal(draws[1][0], 'vignette', 'suffix starts at the vignette (above the scene)');
    assert.equal(draws[1].includes('body-bg'), false, 'opaque body background never repaints after the drain');
    assert.equal(draws[1].length, 188, 'segment-local buffered rest (190 - 2) still paints');
    const gameAt = events.indexOf('game@16');
    assert.ok(gameAt > events.indexOf('draw:html-bg,body-bg'), 'game pass runs after the root prefix');
    assert.ok(gameAt < events.findIndex((e) => e.startsWith('draw:vignette')), 'game pass runs before the suffix');
  } finally {
    boot.dispose();
  }
});

test('m-crossy-seg: segment 1 (337 cumulative) skips the segment-0 lead; foreground UI still paints', async () => {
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
    assert.deepEqual(draws[0], ['html-bg', 'body-bg'], 'segment 0: prefix before the drain');
    assert.equal(draws[1][0], 'vignette', 'segment 0 suffix starts above the scene');
    // M971: segment 0 already emitted [0..190) (prefix + post-drain suffix),
    // so the cumulative segment-1 replay must skip that whole lead — the
    // M933 prefix-only skip (2) double-drew the 188-instance suffix head.
    assert.deepEqual(
      draws[2].slice(0, 3),
      ['ui190', 'ui191', 'ui192'],
      'segment 1: segment-0 lead skipped, suffix starts at the first not-yet-drawn item',
    );
    assert.equal(draws[2].includes('html-bg'), false, 'segment 1 never repaints html bg over the scene');
    assert.equal(draws[2].includes('body-bg'), false, 'segment 1 never repaints body bg #7ecdf2 over the scene');
    assert.equal(draws[2].includes('vignette'), false, 'segment 1 never repaints the segment-0 suffix head');
    assert.equal(draws[2].length, 147, '147-instance tail [190..337) keeps every not-yet-drawn foreground item');
    assert.ok(draws[2].includes('ui336'), 'foreground HUD glyphs still paint on segment 1');
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.segmentPrefixSkips, 1, 'one later-segment skip recorded');
    assert.equal(diag.frames.segmentPrefixSkippedInstances, 190, 'the full segment-0 buffered lead (190) is skipped');
  } finally {
    boot.dispose();
  }
});

test('m-crossy-seg: boxhead-style single-prefix veil split is unchanged (no segmentIndex)', async () => {
  const events = [];
  const { boot, factory } = webglBoot(events, (doc) => {
    const rootIds = [...collectRootNodeIds(doc)];
    const items = [
      { nodeId: rootIds[1], label: 'body-bg', role: 'background', rect: VP_RECT, color: [0, 0, 0, 1] },
      { nodeId: rootIds[1], label: 'opaque-bg', role: 'background', rect: VP_RECT, color: [0, 0, 0, 1] },
      { nodeId: 700, label: 'grad0', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] },
      { nodeId: 700, label: 'grad0b', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] },
      { nodeId: 701, label: 'veil85', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0.85] },
      { nodeId: 701, label: 'veil96', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0.96] },
      { nodeId: 702, label: 'logo', role: 'glyph', rect: [20, 20, 40, 20] },
    ];
    const drawn = pack(items, items.length);
    return [[drawn, undefined]];
  });
  try {
    await boot.init();
    const doc = factory.instances[0].doc;
    const rootIds = collectRootNodeIds(doc);
    const drawn = pack([
      { nodeId: [...rootIds][1], label: 'body-bg', role: 'background', rect: VP_RECT, color: [0, 0, 0, 1] },
      { nodeId: [...rootIds][1], label: 'opaque-bg', role: 'background', rect: VP_RECT, color: [0, 0, 0, 1] },
      { nodeId: 700, label: 'grad0', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] },
      { nodeId: 700, label: 'grad0b', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0] },
      { nodeId: 701, label: 'veil85', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0.85] },
      { nodeId: 701, label: 'veil96', role: 'gradient', rect: VP_RECT, color: [0, 0, 0, 0.96] },
      { nodeId: 702, label: 'logo', role: 'glyph', rect: [20, 20, 40, 20] },
    ], 7);
    assert.deepEqual(
      planPresentSplit(drawn.plan, rootIds),
      { prefix: 4, total: 7 },
      'precondition: legacy boxhead prefix (root + zero-alpha sweep, veil stays above)',
    );
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      drawnLabels(events),
      [
        ['body-bg', 'opaque-bg', 'grad0', 'grad0b'],
        ['veil85', 'veil96', 'logo'],
      ],
      'single-prefix veil split: prefix -> drain -> veil/logo suffix, identical to legacy',
    );
    assert.equal(boot.getDiagnostics().frames.segmentPrefixSkips, undefined, 'no segment diagnostics on the legacy path');
  } finally {
    boot.dispose();
  }
});

test('m-crossy-seg: hostile segment shapes fail closed to the legacy full draw, never throw', async () => {
  const events = [];
  const { boot } = webglBoot(events, (doc) => {
    const full = crossyItems(doc, 20);
    const hostile = [
      // Segment-local buffer (not a same-plan prefix): meta disagrees.
      [{ plan: { items: full, instances: new Float32Array(5 * INSTANCE_STRIDE_FLOATS), count: 5, meta: full.slice(10, 15) }, packed: { buffer: new Float32Array(5 * INSTANCE_STRIDE_FLOATS), instanceCount: 5, strideFloats: INSTANCE_STRIDE_FLOATS } }, 0],
      // Later segment with a count/items mismatch: no skip, legacy draw.
      [pack(full, 12), 1],
      // Null-ish plan on a later segment: passthrough, no throw.
      [{ plan: { items: null, instances: null, count: 0 }, packed: { buffer: new Float32Array(0), instanceCount: 0, strideFloats: INSTANCE_STRIDE_FLOATS } }, 1],
    ];
    return hostile;
  });
  try {
    await boot.init();
    events.length = 0;
    let result;
    assert.doesNotThrow(() => { result = boot.render(16); }, 'frame loop never throws on hostile segment shapes');
    assert.equal(result.rendered, true);
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.segmentPrefixSkips, undefined, 'no skip fired on unexpected shapes');
    assert.equal(diag.frames.presentErrors, 0);
  } finally {
    boot.dispose();
  }
});
