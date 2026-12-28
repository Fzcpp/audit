// M765 — Composite ordering RC2 pre-draw snapshot split.
//
// The bug (M758 RC2): `runtime` drew the whole plan (including an overlay's
// own descendants) before `deps.composite` ran the backdrop blur, so the blur
// snapshot captured the overlay's own text/content instead of only what was
// painted beneath the backdrop element. The fix splits the draw at each
// BACKDROP_BLUR item: earlier segments draw first, then the composite hook
// snapshots/presents that backdrop, then later segments (the subtree) draw.

import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  createSegmentDrawPlan,
  createAirRuntime,
  planBackdropDrawSegments,
} from '../../src/air-runtime/runtime.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';

// ---- pure segment planning ------------------------------------------------

function box(role) { return { kind: RENDER_KIND.BOX, role }; }
function blur() { return { kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', backdropBlur: 8 }; }

test('planBackdropDrawSegments splits content / blur / subtree into segments', () => {
  const plan = { items: [box('background'), box('background'), blur(), box('background'), box('text')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].drawItems.length, 2);
  assert.equal(segs[0].backdropItems.length, 1);
  assert.equal(segs[0].backdropItems[0].itemIndex, 2);
  assert.equal(segs[1].drawItems.length, 2);
  assert.equal(segs[1].backdropItems.length, 0);
});

test('planBackdropDrawSegments returns null without backdrop items', () => {
  assert.equal(planBackdropDrawSegments({ items: [box('background')] }), null);
  assert.equal(planBackdropDrawSegments({ items: [] }), null);
  assert.equal(planBackdropDrawSegments(null), null);
  assert.equal(planBackdropDrawSegments({}), null);
});

test('planBackdropDrawSegments groups adjacent backdrops in one segment', () => {
  const plan = { items: [box('background'), blur(), blur(), box('background')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].backdropItems.length, 2);
  assert.equal(segs[1].drawItems.length, 1);
});

test('planBackdropDrawSegments keeps a leading backdrop segment drawable (empty draw)', () => {
  const plan = { items: [blur(), box('background')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].drawItems.length, 0);
  assert.equal(segs[0].backdropItems.length, 1);
  assert.equal(segs[1].drawItems.length, 1);
});

function planWithBoxes() {
  return {
    items: [box('background'), blur(), box('background')],
    boxes: [
      { nodeId: 1, itemIndex: 0 },
      { nodeId: 2, itemIndex: 1 },
      { nodeId: 3, itemIndex: 2 },
    ],
    textRuns: [],
    images: [],
    backgroundLayers: [],
    backdropBlurs: [{ nodeId: 2, itemIndex: 1, blur: 8 }],
    texturePages: [0],
    gradTable: null,
    itemCount: 3,
  };
}

test('createSegmentDrawPlan slices mirrors to segment-local ordinals (P2-1)', () => {
  const plan = planWithBoxes();
  const segs = planBackdropDrawSegments(plan);
  const seg0 = createSegmentDrawPlan(plan, segs[0], null);
  assert.equal(seg0.items.length, 1);
  // Only this segment's box survives, remapped to local ordinal 0; boxes for
  // the backdrop item and later segments are filtered out (mirrors
  // sliceDrawPlanView), not kept with stale full-plan/global indices.
  assert.deepEqual(seg0.boxes.map((b) => b.itemIndex), [0]);
  assert.deepEqual(seg0.boxes.map((b) => b.nodeId), [1]);
  // Segment view carries only its own backdrop items: seg0 owns the blur.
  assert.equal(seg0.backdropBlurs.length, 1);
  assert.equal(seg0.backdropBlurs[0].itemIndex, 1);
  assert.deepEqual(seg0.texturePages, [0]);
  const seg1 = createSegmentDrawPlan(plan, segs[1], null);
  assert.equal(seg1.items.length, 1);
  assert.deepEqual(seg1.boxes.map((b) => b.itemIndex), [0]);
  assert.deepEqual(seg1.boxes.map((b) => b.nodeId), [3]);
  assert.deepEqual(seg1.texturePages, [0]);
  assert.deepEqual(seg1.backdropBlurs, []);
  assert.equal(segs[0].backdropItems.length, 1);
  assert.equal(segs[0].backdropItems[0].item.nodeId, undefined);
});

// ---- frame-level ordering (recording fakes) -------------------------------

function makeTree({ backdrop = true } = {}) {
  const bgChild = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const textNode = { nodeId: 4, nodeType: 3, textContent: 'HELLO', childNodes: [] };
  const overlayText = { nodeId: 5, nodeType: 3, textContent: 'OVERLAY', childNodes: [] };
  const overlay = { nodeId: 3, tagName: 'DIV', childNodes: [overlayText] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [bgChild, overlay] };
  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.1, 1] }],
    [bgChild, { bgColor: [0.2, 0.2, 0.8, 1] }],
    [textNode, { color: [1, 1, 1, 1] }],
    [overlay, backdrop ? { bgColor: [0, 0, 0, 0.4], backdropBlur: 8 } : { bgColor: [0, 0, 0, 0.4] }],
    [overlayText, { color: [1, 1, 1, 1] }],
  ]);
  const boxesMap = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [bgChild, { x: 10, y: 10, width: 80, height: 24 }],
    [textNode, { x: 12, y: 14, width: 60, height: 16 }],
    [overlay, { x: 0, y: 0, width: 200, height: 120 }],
    [overlayText, { x: 20, y: 20, width: 60, height: 16 }],
  ]);
  return { root, styles, boxesMap };
}

function makeRuntime({ withSnapshot = true, withComposite = true, backdrop = true, presentOnly = false } = {}) {
  const { root, styles, boxesMap } = makeTree({ backdrop });
  const events = [];
  const styleResolver = {
    styleOf: (n) => styles.get(n) || null,
    resolveTree() { return true; },
    resolveDirty() { return true; },
  };
  const layoutEngine = {
    layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; },
  };
  const fontEngine = {
    layoutTree() {},
    layoutText(node) {
      if (node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [20, 20, 60, 16],
          glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
        }],
      };
    },
  };
  const renderer = {
    beginFrame(info) { events.push({ t: 'begin', seg: info.segmentIndex }); },
    drawPlan(input) {
      const kinds = (input.items || []).map((i) => i.kind);
      events.push({ t: 'draw', kinds, roles: (input.items || []).map((i) => i.role) });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame(info) { events.push({ t: 'end', seg: info.segmentIndex }); },
  };
  const composite = withComposite ? (presentOnly ? {
    present(ctx) { events.push({ t: 'composite', phase: ctx.phase, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length }); },
  } : {
    composite(ctx) { events.push({ t: 'composite', phase: ctx.phase, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length }); },
    ...(withSnapshot ? { snapshot(ctx) { events.push({ t: 'snapshot', phase: ctx.phase, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length, blurs: (ctx.backdropBlurs || []).length }); } } : {}),
  }) : undefined;
  const runtime = createAirRuntime({
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    composite,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, events };
}

function planKinds(runtime) {
  const plan = runtime.getPlan ? runtime.getPlan() : runtime.lastPlan;
  return plan;
}

test('pre-draw split: backdrop present runs before the overlay subtree draws', () => {
  const { runtime, events } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const seq = events.map((e) => e.t);
  const drawIdx = events.map((e, i) => (e.t === 'draw' ? i : -1)).filter((i) => i >= 0);
  const presentIdx = events.findIndex((e) => e.t === 'composite');
  const snapIdx = events.findIndex((e) => e.t === 'snapshot');
  assert.ok(snapIdx >= 0, 'snapshot hook ran');
  assert.equal(events[snapIdx].hover, 'pre-draw');
  assert.equal(events[presentIdx].hover, 'pre-draw');
  // First draw segment (background) precedes snapshot/present...
  assert.ok(drawIdx[0] < snapIdx && drawIdx[0] < presentIdx);
  // ...and the subtree draw (after the backdrop) follows the present.
  assert.ok(drawIdx.length >= 2, `expected >=2 draw calls, got ${JSON.stringify(events)}`);
  assert.ok(drawIdx[1] > presentIdx);
  // The blur is presented exactly once for the single backdrop item.
  assert.equal(events.filter((e) => e.t === 'composite').length, 1);
  assert.equal(events[snapIdx].items, 1);
  assert.equal(events[snapIdx].blurs, 1);
});

test('backdrop item without snapshot route fails closed without post-draw composite', () => {
  const { runtime, events } = makeRuntime({ withSnapshot: false });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.phase, 'composite');
  assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(res.nodeId, 3);
  assert.equal(res.itemIndex, 2);
  assert.ok(Array.isArray(res.errors) && res.errors.length === 1, 'structured RenderContractError entry present');
  assert.equal(res.errors[0].field, 'backdrop-filter');
  assert.equal(res.errors[0].nodeId, 3);
  assert.equal(res.errors[0].index, 2);
  assert.match(res.error, /BACKDROP_BLUR|backdrop-filter/);
  assert.match(res.error, /snapshot/);
  assert.equal(events.filter((e) => e.t === 'draw').length, 0, 'no UI draw happens before the fail-closed gate');
  assert.equal(events.filter((e) => e.t === 'snapshot').length, 0);
  assert.equal(events.filter((e) => e.t === 'composite').length, 0, 'post-draw composite fallback never runs');
  const stats = runtime.getStats();
  assert.equal(stats.renderedFrames, 0, 'failed frame is never published as rendered');
  assert.equal(stats.failedFrames, 1);
  assert.match(stats.lastError, /snapshot/);
  const diag = runtime.getDiagnostics();
  assert.equal(diag.errorPhase, 'composite');
  assert.equal(diag.errorCount, 1);
  assert.match(diag.error, /snapshot/);
  assert.equal(diag.frameInFlight, false, 'aborted frame leaves no in-flight diagnostics state');
});

test('backdrop item without composite hook fails closed with zero draws', () => {
  const { runtime, events } = makeRuntime({ withComposite: false });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.phase, 'composite');
  assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(res.nodeId, 3);
  assert.equal(res.itemIndex, 2);
  assert.match(res.error, /BACKDROP_BLUR|backdrop-filter/);
  assert.match(res.error, /snapshot/);
  assert.equal(events.filter((e) => e.t === 'draw').length, 0, 'zero renderer draws on fail-closed backdrop frame');
  assert.equal(events.filter((e) => e.t === 'composite').length, 0);
  assert.equal(runtime.getStats().renderedFrames, 0);
  assert.equal(runtime.getStats().failedFrames, 1);
});

test('non-backdrop plan with composite-only hook still renders and calls composite once after draw', () => {
  const { runtime, events } = makeRuntime({ backdrop: false, withSnapshot: false });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.equal(events.filter((e) => e.t === 'draw').length, 1, 'non-backdrop plan keeps a single unsegmented draw');
  const composites = events.filter((e) => e.t === 'composite');
  assert.equal(composites.length, 1, 'composite-only hook still runs once post-draw');
  assert.equal(composites[0].hover, undefined, 'post-draw composite ctx has no pre-draw hover marker');
  assert.equal(events.filter((e) => e.t === 'snapshot').length, 0, 'snapshot hook is not required or invoked');
  assert.ok(
    events.findIndex((e) => e.t === 'draw') < events.findIndex((e) => e.t === 'composite'),
    'post-draw composite runs after the single draw',
  );
});

test('non-backdrop plan with present-only hook still renders and calls present once after draw', () => {
  const { runtime, events } = makeRuntime({ backdrop: false, withComposite: true, withSnapshot: false, presentOnly: true });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.equal(events.filter((e) => e.t === 'draw').length, 1);
  const presents = events.filter((e) => e.t === 'composite');
  assert.equal(presents.length, 1, 'present-only hook still runs once post-draw');
  assert.equal(presents[0].hover, undefined);
  assert.equal(events.filter((e) => e.t === 'snapshot').length, 0);
  assert.ok(
    events.findIndex((e) => e.t === 'draw') < events.findIndex((e) => e.t === 'composite'),
    'post-draw present runs after the single draw',
  );
});

test('draw segments cover exactly the non-backdrop items', () => {
  const { runtime, events } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true);
  const drawnKinds = events.filter((e) => e.t === 'draw').flatMap((e) => e.kinds);
  assert.ok(!drawnKinds.includes(RENDER_KIND.BACKDROP_BLUR), 'renderer never draws backdrop items');
  assert.ok(drawnKinds.length > 0);
});

// ---- clear-faithful frame lifecycle (P1-2) --------------------------------
// A fake that models the real WebGL2 renderer's beginFrame semantics:
// beginFrame clears the canvas (default clear:true) unless told otherwise.
// A segmented frame must open/close exactly once so earlier segments
// survive; per-segment beginFrame would erase segment 0.

test('clear-faithful renderer: one begin/end per segmented frame, segment 0 survives', () => {
  const { root, styles, boxesMap } = makeTree();
  const canvas = [];
  let begins = 0;
  let ends = 0;
  const renderer = {
    beginFrame(info) {
      begins += 1;
      const clear = !info || info.clear === undefined ? true : Boolean(info.clear);
      if (clear) canvas.length = 0;
    },
    drawPlan(input) {
      for (const item of input.items || []) canvas.push(item.kind);
      return { drawCalls: 1, instanceCount: input.count, drawMs: 0.1 };
    },
    endFrame() { ends += 1; },
  };
  const runtime = createAirRuntime({
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return { runs: [{ text: node.textContent, rect: [20, 20, 60, 16], glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
      },
    },
    renderer,
    composite: {
      snapshot(ctx) { canvas.push('snapshot'); },
      composite(ctx) { canvas.push('composite'); },
    },
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.equal(begins, 2, 'segment-boundary re-begin uses clear:false (no second clear)');
  assert.equal(ends, 1, 'endFrame runs once per segmented frame');
  // Segment 0 content is still on the canvas after the subtree draw: the
  // single clear happened before segment 0, never between segments.
  assert.ok(canvas.length >= 3, `expected accumulated canvas, got ${JSON.stringify(canvas)}`);
  assert.equal(canvas[0], RENDER_KIND.BOX);
  const snapAt = canvas.indexOf('snapshot');
  assert.ok(snapAt > 0 && snapAt < canvas.length - 1, `snapshot must sit between segments, got ${JSON.stringify(canvas)}`);
});

// ---- integration with the real air-composite pipeline ---------------------

test('integrates with createCompositePipeline via pre-draw snapshot split (P1-1)', async () => {
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const { createFboPool } = await import('../../src/air-composite/fbo-pool.mjs');
  const { createMockGL } = await import('../air-composite/helpers.mjs');
  const seen = [];
  const { root, styles, boxesMap } = makeTree();
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { width: 400, height: 300 },
    layers: [{
      name: 'probe',
      phase: 'before-blur',
      run(ctx) { seen.push({ phase: ctx.phase, called: true }); },
    }],
  });
  assert.equal(typeof pipeline.snapshot, 'function', 'real pipeline exposes snapshot() (P1-1)');
  // Order trace across runtime draws and the real mock-GL pipeline: the
  // segment snapshot copy must land between the background draw and the
  // subtree draw, and the blur must apply exactly the segment's backdrop
  // item (never re-blurred on a later segment).
  const events = [];
  const order = [];
  const origDraw = env.gl.drawArrays;
  if (typeof origDraw === 'function') {
    env.gl.drawArrays = function (...args) { order.push('gl-draw'); return origDraw.apply(this, args); };
  }
  const origCopy = env.gl.copyTexSubImage2D;
  if (typeof origCopy === 'function') {
    env.gl.copyTexSubImage2D = function (...args) { order.push('gl-copy'); return origCopy.apply(this, args); };
  }
  const runtime = createAirRuntime({
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return { runs: [{ text: node.textContent, rect: [20, 20, 60, 16], glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
      },
    },
    renderer: {
      drawPlan(input) { events.push(['draw', input.count]); order.push('runtime-draw'); return { drawCalls: 1, instanceCount: input.count, drawMs: 0.1 }; },
    },
    composite: pipeline,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const drawCount = events.filter((e) => e[0] === 'draw').length;
  assert.ok(drawCount >= 2, `real pipeline takes the segmented path, got ${drawCount} draws`);
  const stats = pipeline.getStats();
  assert.equal(stats.snapshots, 1, 'exactly one pre-draw snapshot taken');
  assert.equal(stats.segmentPresents, 1, 'segment blurred exactly once (no re-blur)');
  assert.equal(stats.backdropApplied, 1, 'only the segment backdrop item was blurred');
  assert.equal(pool.getStats().inUse, 0, 'snapshot FBO released after present');
  // Ordering: background draw -> snapshot copy -> subtree draw.
  const firstDraw = order.indexOf('runtime-draw');
  const copyAt = order.indexOf('gl-copy');
  const secondDraw = order.indexOf('runtime-draw', firstDraw + 1);
  assert.ok(firstDraw >= 0 && copyAt > firstDraw, `snapshot copy follows segment-0 draw: ${JSON.stringify(order)}`);
  assert.ok(secondDraw > copyAt, `subtree draw follows snapshot copy: ${JSON.stringify(order)}`);
  assert.equal(stats.failures, 0, 'segmented present ran without failures');
  assert.equal(stats.backdropRuns, 1, 'exactly one backdrop run for the single segment');
  assert.equal(seen.length, 1, 'before-blur layer runs once around the segmented blur step');
  pipeline.dispose();
});

// ---- M851 r2 (P1-A): element-filter items in the segmented path -----------
// Shape mirrors render-plan emission: LAYER_QUAD role='filter' + filterState.
function filterQuad() {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    filterState: { steps: [{ name: 'brightness' }], alpha: 1, filterAlpha: 1, clampEachStep: true },
    filter: { steps: [{ name: 'brightness' }], alpha: 1 },
  };
}

test('m851 r2: planBackdropDrawSegments excludes filter items from drawItems (no segment boundary)', () => {
  const plan = { items: [box('background'), blur(), filterQuad(), box('background'), filterQuad(), box('text')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2, 'filter items do not split segments');
  assert.equal(segs[0].drawItems.length, 1, 'only the background draws in segment 0');
  assert.equal(segs[0].backdropItems.length, 1);
  assert.deepEqual(segs[0].filterItems.map((f) => f.itemIndex), [2]);
  assert.deepEqual(segs[1].drawItems.map((d) => d.fullIndex), [3, 5]);
  assert.deepEqual(segs[1].filterItems.map((f) => f.itemIndex), [4], 'trailing filter rides the trailing segment');
  const drawnKinds = segs.flatMap((s) => s.drawItems.map((d) => d.item.kind));
  assert.ok(!drawnKinds.includes(RENDER_KIND.LAYER_QUAD), 'filter quads never enter draw segments');
  assert.ok(!drawnKinds.includes(RENDER_KIND.BACKDROP_BLUR));
});

test('m851 r2: createSegmentDrawPlan carries segment filters at full-plan indices and never packs a filter quad', () => {
  const fq = filterQuad();
  const plan = {
    items: [box('background'), blur(), fq, box('background')],
    boxes: [
      { nodeId: 1, itemIndex: 0 },
      { nodeId: 2, itemIndex: 1 },
      { nodeId: 3, itemIndex: 2 },
      { nodeId: 4, itemIndex: 3 },
    ],
    textRuns: [],
    images: [],
    backgroundLayers: [],
    backdropBlurs: [{ nodeId: 2, itemIndex: 1, blur: 8 }],
    filters: [{ nodeId: 2, itemIndex: 2, blur: 0 }],
    texturePages: [0],
    gradTable: null,
    itemCount: 4,
  };
  const segs = planBackdropDrawSegments(plan);
  const seg0 = createSegmentDrawPlan(plan, segs[0], null);
  assert.deepEqual(seg0.items.map((i) => i.kind), [RENDER_KIND.BOX], 'filter quad excluded from segment items');
  assert.deepEqual(seg0.filters.map((f) => f.itemIndex), [2], 'segment filters keep full-plan indices like backdropBlurs');
  assert.equal(seg0.filters[0].role, 'filter');
  const seg1 = createSegmentDrawPlan(plan, segs[1], null);
  assert.deepEqual(seg1.filters, [], 'trailing segment carries no filters');
  // Hand-built segment smuggling a filter into drawItems also degrades.
  const smuggled = createSegmentDrawPlan(plan, {
    drawItems: [{ item: fq, fullIndex: 2 }, { item: box('background'), fullIndex: 3 }],
    backdropItems: [],
    filterItems: [],
  }, null);
  assert.deepEqual(smuggled.items.map((i) => i.kind), [RENDER_KIND.BOX]);
  assert.deepEqual(smuggled.filters.map((f) => f.itemIndex), [2], 'smuggled filter carried in the mirror, not drawn');
});

test('m851 r2: frame with backdrop-filter + element filter renders segmented without leaking a LAYER_QUAD to the renderer', () => {
  const { root, styles, boxesMap } = makeTree();
  // The corpus co-occurrence: one element, backdrop blur AND element filter.
  styles.get(root).backdropBlur = 0;
  const overlay = root.childNodes[1];
  styles.set(overlay, {
    bgColor: [0, 0, 0, 0.4],
    backdropBlur: 8,
    filter: [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.1 }],
  });
  const drawnRoles = [];
  const snapshots = [];
  const runtime = createAirRuntime({
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return {
          runs: [{
            text: node.textContent,
            rect: [20, 20, 60, 16],
            glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
          }],
        };
      },
    },
    renderer: {
      drawPlan(input) {
        for (const item of input.items || []) {
          drawnRoles.push(item.role);
          assert.notEqual(item.kind, RENDER_KIND.LAYER_QUAD, 'renderer must never receive a filter quad');
          assert.notEqual(item.kind, RENDER_KIND.BACKDROP_BLUR, 'renderer must never receive a backdrop item');
        }
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
      },
    },
    composite: {
      snapshot(ctx) { snapshots.push(ctx); },
      composite() {},
    },
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.ok(!drawnRoles.includes('filter'), 'no filter item reached renderer.drawPlan');
  const withFilters = snapshots.filter((c) => (c.filterItems || []).length > 0);
  assert.ok(withFilters.length >= 1, 'segment snapshot ctx carries the filter item');
  assert.equal(withFilters[0].filterItems[0].item.role, 'filter');
  assert.ok(Number.isInteger(withFilters[0].filterItems[0].itemIndex), 'filter carried at full-plan index');
});
