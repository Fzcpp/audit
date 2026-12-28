// M1511 — BACKDROP_BLUR paint order, no-self-blur segmentation, mirror contract
// and fail-closed composite errors (blueprint §2.5 / §4.2 / §4.5).
//
// Pure Node only: real buildRenderPlan + real createAirRuntime frame execution
// against instrumented fake renderer/composite hooks that record the ordered
// trace of every drawn item, snapshot and backdrop present.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import {
  createAirRuntime,
  createSegmentDrawPlan,
  planBackdropDrawSegments,
} from '../../src/air-runtime/runtime.mjs';

const VP = Object.freeze({ width: 400, height: 300 });
const SHADOW_LAYERS = [
  { offsetX: 0, offsetY: 4, blur: 6, spread: 0, color: [0, 0, 0, 0.5], inset: false },
  { offsetX: 0, offsetY: 1, blur: 0, spread: 0, color: [1, 1, 1, 0.25], inset: true },
];
const GLASS_STYLE = {
  backdropBlur: 8,
  bgColor: [0.2, 0.2, 0.2, 0.5],
  borderWidth: 2,
  borderColor: [1, 1, 1, 1],
  borderRadius: '10px 20px / 30px 40px',
  shadowRef: SHADOW_LAYERS,
};

function el(nodeId, tagName = 'DIV', childNodes = [], extra = {}) {
  return { nodeId, tagName, childNodes, ...extra };
}
function textEl(nodeId, text) {
  return { nodeId, nodeType: 3, textContent: text, childNodes: [] };
}
function summarizeItem(item) {
  return {
    kind: item.kind,
    role: item.role,
    nodeId: item.nodeId,
    rect: Array.isArray(item.rect) ? item.rect.slice() : null,
    color: Array.isArray(item.color) ? item.color.slice() : null,
  };
}

function makeRecorder() {
  const trace = [];
  const state = { drawnCount: 0, drawCalls: 0, draws: [] };
  const renderer = {
    beginFrame(info) {
      const clear = !info || info.clear === undefined ? true : Boolean(info.clear);
      if (clear) state.drawnCount = 0;
      trace.push({ op: 'begin', clear });
    },
    drawPlan(input, packed, ctx) {
      const items = Array.isArray(input && input.items) ? input.items : [];
      const total = Number.isInteger(input && input.count)
        ? input.count
        : (Number.isInteger(input && input.instanceCount) ? input.instanceCount : items.length);
      const slice = items.slice(state.drawnCount, total);
      const summaries = slice.map(summarizeItem);
      trace.push({
        op: 'draw',
        segmentIndex: ctx && Number.isInteger(ctx.segmentIndex) ? ctx.segmentIndex : 0,
        from: state.drawnCount,
        to: total,
        items: summaries,
      });
      for (const summary of summaries) trace.push({ op: 'item', ...summary });
      state.drawnCount = total;
      state.drawCalls += 1;
      state.draws.push({ from: state.drawnCount - summaries.length, to: total, items: summaries });
      return { drawCalls: 1, instanceCount: total, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame() {
      trace.push({ op: 'end' });
    },
  };
  return { trace, state, renderer };
}

function summarizeBackdropItems(ctx, key) {
  return (ctx[key] || []).map((entry) => {
    const item = entry && typeof entry === 'object' && entry.item ? entry.item : entry;
    return item ? item.nodeId : null;
  });
}

function makeTraceComposite(trace, overrides = {}) {
  const snapshots = [];
  const compositeCalls = [];
  const composite = {
    snapshot(ctx) {
      snapshots.push(ctx);
      trace.push({
        op: 'snapshot',
        segmentIndex: ctx.segmentIndex,
        phase: ctx.phase,
        hover: ctx.backdropHover,
        nodeIds: summarizeBackdropItems(ctx, 'backdropItems'),
        itemIndices: (ctx.backdropItems || []).map((b) => b.itemIndex),
        blurs: (ctx.backdropBlurs || []).map((b) => b.blur),
        planItems: ctx.plan && Array.isArray(ctx.plan.items) ? ctx.plan.items.map(summarizeItem) : null,
        planBackdropIndices: ctx.plan && Array.isArray(ctx.plan.backdropBlurs)
          ? ctx.plan.backdropBlurs.map((b) => b.itemIndex)
          : null,
      });
      if (typeof overrides.snapshot === 'function') return overrides.snapshot(ctx);
      return {
        ok: true,
        present(presentCtx) {
          trace.push({
            op: 'present',
            segmentIndex: presentCtx.segmentIndex,
            nodeIds: summarizeBackdropItems(presentCtx, 'backdropItems'),
          });
          if (typeof overrides.present === 'function') return overrides.present(presentCtx);
          return { ok: true };
        },
        release() {},
      };
    },
    composite(ctx) {
      compositeCalls.push(ctx);
      trace.push({
        op: 'present',
        phase: ctx.phase,
        via: 'composite',
        nodeIds: summarizeBackdropItems(ctx, 'backdropItems'),
      });
      if (typeof overrides.composite === 'function') return overrides.composite(ctx);
      return { ok: true };
    },
  };
  return { composite, snapshots, compositeCalls };
}

function createMainRig(options = {}) {
  const rootClip = Boolean(options.rootClip);
  const glassText = textEl(5, 'GLASS');
  const glass = el(4, 'IMG', [glassText], { attributes: new Map([['src', 'glass.png']]) });
  const belowA = el(2, 'DIV');
  const belowB = el(3, 'DIV');
  const above = el(6, 'DIV');
  const root = el(1, 'DIV', [belowA, belowB, glass, above]);
  const styles = new Map([
    [root, rootClip
      ? { bgColor: [0.05, 0.05, 0.08, 1], overflowX: 'hidden', overflowY: 'hidden' }
      : { bgColor: [0.05, 0.05, 0.08, 1] }],
    [belowA, { bgColor: [0.1, 0.2, 0.9, 1] }],
    [belowB, { bgColor: [0.1, 0.7, 0.2, 1] }],
    [glass, { ...GLASS_STYLE, ...(options.glassStyle || {}) }],
    [glassText, { color: [1, 1, 1, 1] }],
    [above, { bgColor: [0.9, 0.1, 0.1, 1] }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [belowA, { x: 10, y: 10, width: 80, height: 40 }],
    [belowB, { x: 100, y: 10, width: 80, height: 40 }],
    [glass, { x: 40, y: 80, width: 200, height: 100 }],
    [glassText, { x: 50, y: 100, width: 80, height: 20 }],
    [above, { x: 10, y: 220, width: 120, height: 30 }],
  ]);
  const resourceMap = {
    'glass.png': { page: 2, naturalWidth: 200, naturalHeight: 100, src: 'glass.png' },
  };
  const sideTables = {};
  const recorder = makeRecorder();
  const hasCustomComposite = Object.prototype.hasOwnProperty.call(options, 'composite');
  const traced = hasCustomComposite ? null : makeTraceComposite(recorder.trace, options.compositeOverrides || {});
  const composite = hasCustomComposite ? options.composite : traced.composite;
  const runtime = createAirRuntime({
    styleResolver: {
      styleOf: (node) => styles.get(node) || null,
      resolveTree: () => ({ styles, sideTables }),
      resolveDirty: () => ({ styles, sideTables }),
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        const box = boxes.get(node) || { x: 0, y: 0, width: 60, height: 16 };
        return {
          runs: [{
            text: node.textContent,
            rect: [box.x, box.y, box.width, box.height],
            glyphs: [{ rect: [box.x, box.y, 8, box.height], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
          }],
        };
      },
    },
    renderer: recorder.renderer,
    ...(composite !== undefined ? { composite } : {}),
    resourceMap,
    viewport: { ...VP },
    now: () => 1000,
  });
  runtime.init({ root });
  return {
    runtime,
    trace: recorder.trace,
    state: recorder.state,
    snapshots: traced ? traced.snapshots : (options.snapshots || []),
    compositeCalls: traced ? traced.compositeCalls : (options.compositeCalls || []),
    nodes: { root, belowA, belowB, glass, glassText, above },
    styles,
    boxes,
    render: (timestamp = 16) => runtime.renderFrame(timestamp),
    clearTrace() {
      recorder.trace.length = 0;
    },
  };
}

function frameEvents(trace) {
  return trace.filter((e) => e.op === 'item' || e.op === 'snapshot' || e.op === 'present' || e.op === 'draw');
}
function cloneTrace(trace) {
  return JSON.parse(JSON.stringify(trace));
}

// ---------------------------------------------------------------------------
// 1. Pre-draw trace: snapshot/blur after below items, before own paint
// ---------------------------------------------------------------------------

test('M1511: snapshot and blur run after all below items and before the backdrop element own shadow/bg/border/image/child text', () => {
  const rig = createMainRig();
  const res = rig.render(0);
  assert.equal(res.rendered, true, JSON.stringify(res));

  // Plan paint order itself: BACKDROP_BLUR precedes every own item.
  const plan = rig.snapshots[0].plan;
  assert.deepEqual(
    plan.items.map((i) => [i.kind, i.role, i.nodeId]),
    [
      [RENDER_KIND.BOX, 'background', 1],
      [RENDER_KIND.BOX, 'background', 2],
      [RENDER_KIND.BOX, 'background', 3],
      [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur', 4],
      [RENDER_KIND.BOX, 'shadow', 4],
      [RENDER_KIND.BOX, 'background', 4],
      [RENDER_KIND.BOX, 'shadow', 4],
      [RENDER_KIND.TEXTURE_QUAD, 'image', 4],
      [RENDER_KIND.GLYPH, 'glyph', 5],
      [RENDER_KIND.BOX, 'background', 6],
    ],
  );
  assert.equal(plan.items[3].blur, 8);
  assert.deepEqual(plan.items[3].radius, [10, 20, 10, 20], 'elliptical rx quad');
  assert.deepEqual(plan.items[3].radiusY, [30, 40, 30, 40], 'elliptical ry quad');

  const trace = rig.trace;
  const snapshotIdx = trace.findIndex((e) => e.op === 'snapshot');
  const presentIdx = trace.findIndex((e) => e.op === 'present');
  assert.ok(snapshotIdx >= 0, 'pre-draw snapshot ran');
  assert.ok(presentIdx > snapshotIdx, 'blur present runs after snapshot');

  const itemEntries = trace
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.op === 'item');
  const below = itemEntries.filter(({ event }) => event.nodeId === 1 || event.nodeId === 2 || event.nodeId === 3);
  assert.equal(below.length, 3, 'root + two below elements drew');
  for (const { index } of below) {
    assert.ok(index < snapshotIdx, `below item (trace ${index}) drew before snapshot (${snapshotIdx})`);
  }
  assert.equal(
    itemEntries.filter(({ event }) => event.kind === RENDER_KIND.BACKDROP_BLUR).length,
    0,
    'renderer never draws a BACKDROP_BLUR item',
  );

  const glassOwn = itemEntries.filter(({ event }) => event.nodeId === 4 || event.nodeId === 5);
  assert.ok(glassOwn.length >= 5, `expected shadow/bg/inset-shadow/image/glyph, got ${glassOwn.length}`);
  for (const { index, event } of glassOwn) {
    assert.ok(index > presentIdx, `backdrop element own item ${event.role} (trace ${index}) must draw after blur present (${presentIdx})`);
  }
  assert.ok(
    glassOwn.every(({ index }) => index > snapshotIdx),
    'own paint never precedes the snapshot',
  );
  // Backdrop element own paint order: outer shadow -> bg/border -> inset shadow -> image -> child glyph.
  assert.deepEqual(
    glassOwn.filter(({ event }) => event.nodeId === 4).map(({ event }) => event.role),
    ['shadow', 'background', 'shadow', 'image'],
  );
  assert.equal(glassOwn[glassOwn.length - 1].event.nodeId, 5, 'child text glyph is the last own item');
  assert.equal(glassOwn[glassOwn.length - 1].event.role, 'glyph');

  const above = itemEntries.filter(({ event }) => event.nodeId === 6);
  assert.equal(above.length, 1);
  assert.ok(above[0].index > glassOwn[glassOwn.length - 1].index, 'above element draws after the whole backdrop element');

  // Snapshot ctx captures only the backdrop element item (and nothing of its own paint).
  const ctx = rig.snapshots[0];
  assert.equal(ctx.phase, 'pre-draw-snapshot');
  assert.equal(ctx.backdropHover, 'pre-draw');
  assert.deepEqual(ctx.backdropItems.map((b) => b.itemIndex), [3]);
  assert.equal(ctx.backdropItems[0].item.kind, RENDER_KIND.BACKDROP_BLUR);
  assert.equal(ctx.backdropItems[0].item.nodeId, 4);
  assert.deepEqual(ctx.backdropBlurs.map((b) => b.blur), [8]);
  assert.deepEqual(trace[snapshotIdx].nodeIds, [4]);
  assert.deepEqual(trace[snapshotIdx].itemIndices, [3]);
  assert.deepEqual(trace[presentIdx].nodeIds, [4]);

  // Segments drawn: first segment is exactly the pre-backdrop prefix, second is the rest.
  const drawEvents = trace.filter((e) => e.op === 'draw');
  assert.equal(drawEvents.length, 2);
  assert.deepEqual(drawEvents[0].items.map((i) => i.nodeId), [1, 2, 3]);
  assert.deepEqual(drawEvents[1].items.map((i) => [i.kind, i.role, i.nodeId]), [
    [RENDER_KIND.BOX, 'shadow', 4],
    [RENDER_KIND.BOX, 'background', 4],
    [RENDER_KIND.BOX, 'shadow', 4],
    [RENDER_KIND.TEXTURE_QUAD, 'image', 4],
    [RENDER_KIND.GLYPH, 'glyph', 5],
    [RENDER_KIND.BOX, 'background', 6],
  ]);
});

// ---------------------------------------------------------------------------
// 2. Plan index consistency + backdropBlurs mirror contract
// ---------------------------------------------------------------------------

test('M1511: plan.backdropBlurs indices stay consistent after moving BACKDROP_BLUR before own paint (multi-layer/shadow/clip)', () => {
  const NOTE_POINTS = [[40, 80], [240, 80], [240, 180], [40, 180]];
  const glassText = textEl(5, 'GLASS');
  const glass = el(4, 'IMG', [glassText], { attributes: new Map([['src', 'glass.png']]) });
  const below = el(2, 'DIV');
  const above = el(6, 'DIV');
  const root = el(1, 'DIV', [below, glass, above]);
  const styles = new Map([
    [root, { bgColor: [0.05, 0.05, 0.08, 1], overflowX: 'hidden', overflowY: 'hidden' }],
    [below, { bgColor: [0.1, 0.2, 0.9, 1] }],
    [glass, {
      ...GLASS_STYLE,
      backdropBlur: 6,
      backgroundLayers: [
        { type: 'gradient', gradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
        { type: 'gradient', gradient: { kind: 'linear', angle: 180, stops: [{ offset: 0, color: [0, 1, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
      ],
    }],
    [glassText, { color: [1, 1, 1, 1] }],
    [above, { bgColor: [0.9, 0.1, 0.1, 1] }],
  ]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [below, { x: 10, y: 10, width: 80, height: 40 }],
    [glass, { x: 40, y: 80, width: 200, height: 100 }],
    [glassText, { x: 50, y: 100, width: 80, height: 20 }],
    [above, { x: 10, y: 220, width: 120, height: 30 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    boxExtrasOf: (node) => (node === glass ? { clipPath: { type: 'polygon', fillRule: 'nonzero', points: NOTE_POINTS } } : null),
    resourceMap: { 'glass.png': { page: 2, naturalWidth: 200, naturalHeight: 100, src: 'glass.png' } },
    textRunsProvider: (node) => (node === glassText
      ? { runs: [{ text: 'GLASS', rect: [50, 100, 80, 20], glyphs: [{ rect: [50, 100, 8, 20], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] }
      : null),
    viewport: VP,
  });

  const backdropIndices = plan.items
    .map((item, index) => (item.kind === RENDER_KIND.BACKDROP_BLUR ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(backdropIndices.length, 1, 'single BACKDROP_BLUR item for one backdrop element');
  assert.equal(plan.backdropBlurs.length, 1, 'one backdropBlurs mirror entry');
  const blurIndex = backdropIndices[0];
  const mirror = plan.backdropBlurs[0];
  const blurItem = plan.items[blurIndex];
  assert.equal(mirror.itemIndex, blurIndex, 'mirror points at the real emitted item index');
  assert.equal(mirror.nodeId, 4);
  assert.equal(mirror.blur, 6);
  assert.deepEqual(mirror.bounds, [40, 80, 200, 100]);
  assert.deepEqual(mirror.rect, [40, 80, 200, 100]);
  assert.equal(mirror.opacity, blurItem.opacity);
  assert.deepEqual(mirror.radius, blurItem.radius);
  assert.deepEqual(mirror.radius, [10, 20, 10, 20]);
  assert.deepEqual(mirror.radiusY, blurItem.radiusY);
  assert.deepEqual(mirror.radiusY, [30, 40, 30, 40]);
  assert.deepEqual(mirror.clipRect, [0, 0, 400, 300], 'mirror carries element clipRect');
  assert.deepEqual(mirror.clipRect, blurItem.clipRect);
  assert.deepEqual(mirror.clipPath, { type: 'polygon', fillRule: 'nonzero', points: NOTE_POINTS });
  assert.deepEqual(mirror.clipPath, blurItem.clipPath);
  assert.equal(plan.items[mirror.itemIndex].kind, RENDER_KIND.BACKDROP_BLUR);
  assert.equal(plan.items[mirror.itemIndex].nodeId, mirror.nodeId);

  // Backdrop emission precedes every own item of the element and its descendants.
  const ownItemIndices = plan.items
    .map((item, index) => ((item.nodeId === 4 || item.nodeId === 5) && index !== blurIndex ? index : -1))
    .filter((index) => index >= 0);
  assert.ok(ownItemIndices.length >= 6, `expected shadow/bg/gradients/border/inset-shadow/image/glyph, got ${ownItemIndices.length}`);
  for (const index of ownItemIndices) {
    assert.ok(index > blurIndex, `own item ${index} (${plan.items[index].role}) comes after backdrop ${blurIndex}`);
  }
  const ownRoles = ownItemIndices.map((index) => plan.items[index].role);
  assert.ok(ownRoles.includes('shadow'));
  assert.ok(ownRoles.includes('background'));
  assert.equal(ownRoles.filter((role) => role === 'gradient').length, 2, 'both background layers emit');
  assert.ok(ownRoles.includes('border'));
  assert.ok(ownRoles.includes('image'));
  assert.ok(ownRoles.includes('glyph'));

  // Non-backdrop relative paint order: rows in tree order, then glass own
  // items, then the above sibling; every non-backdrop item appears once.
  const nonBackdropIndices = plan.items
    .map((item, index) => (item.kind === RENDER_KIND.BACKDROP_BLUR ? -1 : index))
    .filter((index) => index >= 0);
  assert.deepEqual(nonBackdropIndices, [...nonBackdropIndices].sort((a, b) => a - b));
  assert.equal(nonBackdropIndices[0], 0);
  assert.equal(plan.items[0].nodeId, 1);
  assert.equal(plan.items[nonBackdropIndices[1]].nodeId, 2);
  assert.equal(plan.items[nonBackdropIndices[nonBackdropIndices.length - 1]].nodeId, 6);

  // Every mirror (boxes/images/backgroundLayers) still points at its real item.
  for (const box of plan.boxes) {
    const item = plan.items[box.itemIndex];
    assert.ok(item, `box itemIndex ${box.itemIndex} resolves`);
    assert.equal(item.nodeId, box.nodeId, 'box mirror nodeId matches its item');
    assert.equal(item.role, box.role, 'box mirror role matches its item');
  }
  for (const image of plan.images) {
    const item = plan.items[image.itemIndex];
    assert.ok(item, `image itemIndex ${image.itemIndex} resolves`);
    assert.equal(item.nodeId, image.nodeId);
    assert.equal(item.role, 'image');
  }
  assert.ok(plan.backgroundLayers.length >= 1);
  for (const entry of plan.backgroundLayers) {
    for (const layer of entry.layers) {
      const item = plan.items[layer.itemIndex];
      assert.ok(item, `background layer itemIndex ${layer.itemIndex} resolves`);
      assert.equal(item.nodeId, entry.nodeId);
      assert.equal(item.layerIndex, layer.index);
    }
  }

  // Draw view drops the backdrop item and remaps the remaining mirrors.
  const drawPlan = createDrawRenderPlan(plan);
  assert.notEqual(drawPlan, plan);
  assert.equal(drawPlan.items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(drawPlan.items.length, plan.items.length - 1);
  for (const box of drawPlan.boxes) {
    const item = drawPlan.items[box.itemIndex];
    assert.ok(item);
    assert.equal(item.nodeId, box.nodeId);
    assert.equal(item.role, box.role);
  }
  assert.equal(drawPlan.backdropBlurs, plan.backdropBlurs, 'full-plan backdrop mirror kept intact');

  // Backdrop-blur pass input contract: the bare mirror carries every field
  // parseItemMask/computeRegionFromItem read (bounds/rect, clipRect, rx quad
  // radius, ry quad radiusY, polygon clipPath, blur, opacity) matching the item.
  assert.deepEqual(mirror.bounds, blurItem.bounds);
  assert.deepEqual(mirror.rect, blurItem.rect);
  assert.deepEqual(mirror.clipRect, blurItem.clipRect);
  assert.deepEqual(mirror.radius, blurItem.radius);
  assert.deepEqual(mirror.radiusY, blurItem.radiusY);
  assert.equal(mirror.clipPath.type, 'polygon');
  assert.equal(mirror.blur, blurItem.blur);
  assert.equal(mirror.opacity, blurItem.opacity);
  assert.equal(mirror.itemIndex, plan.items.indexOf(blurItem));

  // Segment planning partitions the non-backdrop draw items in plan order,
  // exactly once, with full-plan backdrop item indices.
  const segments = planBackdropDrawSegments(plan);
  assert.ok(segments);
  assert.deepEqual(
    segments.flatMap((segment) => segment.drawItems.map((d) => d.fullIndex)),
    nonBackdropIndices,
    'segments cover every non-backdrop item once in plan order',
  );
  assert.deepEqual(
    segments.flatMap((segment) => segment.backdropItems.map((b) => b.itemIndex)),
    backdropIndices,
  );
  const seg0 = createSegmentDrawPlan(plan, segments[0], null);
  const seg1 = createSegmentDrawPlan(plan, segments[1], null);
  assert.equal(seg0.items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(seg0.items.length, 2, 'below root + below element draw before snapshot');
  assert.equal(seg1.items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(seg1.items.length, plan.items.length - 1 - seg0.items.length);
});

test('M1511: multi-background/shadow/filter elements and pseudo-elements emit exactly one BACKDROP_BLUR before own paint', () => {
  const textNode = textEl(2, 'X');
  const host = el(1, 'DIV', [textNode]);
  const twoLayers = [
    { type: 'gradient', gradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
    { type: 'gradient', gradient: { kind: 'linear', angle: 180, stops: [{ offset: 0, color: [0, 1, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
  ];
  const plan = buildRenderPlan({
    root: host,
    styleOf: (node) => (node === host
      ? {
        backdropBlur: 7,
        bgColor: [0.2, 0.2, 0.2, 0.7],
        borderWidth: 2,
        borderColor: [1, 1, 1, 1],
        shadowRef: SHADOW_LAYERS,
        backgroundLayers: twoLayers,
        filter: [{ type: 'brightness', value: 1.5 }],
      }
      : { color: [1, 1, 1, 1] }),
    layoutOf: (node) => (node === host
      ? { x: 0, y: 0, width: 200, height: 100 }
      : { x: 10, y: 10, width: 40, height: 20 }),
    pseudoElements: [{
      originNode: host,
      pseudo: '::before',
      style: {
        backdropBlur: 3,
        bgColor: [0.9, 0.1, 0.1, 0.8],
        borderWidth: 1,
        borderColor: [1, 1, 1, 1],
        shadowRef: SHADOW_LAYERS,
      },
      layoutBox: { x: 4, y: 4, w: 50, h: 24 },
    }],
    textRunsProvider: () => ({
      runs: [{ text: 'X', rect: [10, 10, 40, 20], glyphs: [{ rect: [10, 10, 8, 20], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }],
    }),
    viewport: VP,
  });
  const backdropItems = plan.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.kind === RENDER_KIND.BACKDROP_BLUR);
  assert.equal(backdropItems.length, 2, 'one backdrop item per element/pseudo, never per background layer');
  assert.deepEqual(
    backdropItems.map(({ item }) => [item.nodeId, item.pseudo || null, item.blur]),
    [[1, null, 7], [1, '::before', 3]],
  );
  assert.equal(plan.backdropBlurs.length, 2);
  for (const b of plan.backdropBlurs) {
    assert.equal(plan.items[b.itemIndex].kind, RENDER_KIND.BACKDROP_BLUR);
    assert.equal(plan.items[b.itemIndex].nodeId, b.nodeId);
    assert.equal(plan.items[b.itemIndex].pseudo || null, b.pseudo || null);
    assert.equal(plan.items[b.itemIndex].blur, b.blur);
  }

  const elementBlurIdx = backdropItems[0].index;
  const pseudoBlurIdx = backdropItems[1].index;
  const elementOwn = plan.items
    .map((item, index) => ({ item, index }))
    .filter(({ item, index }) => index !== elementBlurIdx && (item.nodeId === 1 || item.nodeId === 2) && !item.pseudo);
  const elementRoles = elementOwn.map(({ item }) => item.role);
  assert.ok(elementRoles.includes('shadow'));
  assert.equal(elementRoles.filter((role) => role === 'gradient').length, 2, 'both background layers paint');
  assert.ok(elementRoles.includes('border'));
  assert.ok(elementRoles.includes('filter'));
  assert.ok(elementRoles.includes('glyph'));
  assert.equal(elementOwn.filter(({ item }) => item.kind === RENDER_KIND.BACKDROP_BLUR).length, 0);
  for (const { index, item } of elementOwn) {
    assert.ok(index > elementBlurIdx, `element own item ${item.role} (index ${index}) comes after backdrop ${elementBlurIdx}`);
  }
  const pseudoOwn = plan.items
    .map((item, index) => ({ item, index }))
    .filter(({ item, index }) => index !== pseudoBlurIdx && item.pseudo === '::before');
  assert.ok(pseudoOwn.length >= 2, 'pseudo outer shadow + bg/border own paint emitted');
  for (const { index, item } of pseudoOwn) {
    assert.ok(index > pseudoBlurIdx, `pseudo own item ${item.role} (index ${index}) comes after its backdrop ${pseudoBlurIdx}`);
    assert.ok(index > elementBlurIdx, 'pseudo paints after the origin element own paint');
  }
});

// ---------------------------------------------------------------------------
// 3. Multiple sequential backdrop elements A then B
// ---------------------------------------------------------------------------

function createSequentialRig() {
  const textA = textEl(101, 'A');
  const textB = textEl(102, 'B');
  const below = el(9, 'DIV');
  const a = el(10, 'DIV', [textA]);
  const b = el(11, 'DIV', [textB]);
  const above = el(12, 'DIV');
  const root = el(1, 'DIV', [below, a, b, above]);
  const styles = new Map([
    [root, { bgColor: [0.05, 0.05, 0.05, 1] }],
    [below, { bgColor: [0.2, 0.3, 0.8, 1] }],
    [a, { bgColor: [0.2, 0.2, 0.2, 0.6], borderWidth: 1, borderColor: [1, 1, 1, 1], backdropBlur: 4 }],
    [textA, { color: [1, 1, 1, 1] }],
    [b, { bgColor: [0.3, 0.1, 0.1, 0.6], borderWidth: 1, borderColor: [1, 1, 1, 1], backdropBlur: 9 }],
    [textB, { color: [1, 1, 1, 1] }],
    [above, { bgColor: [0.8, 0.2, 0.2, 1] }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [below, { x: 10, y: 10, width: 80, height: 40 }],
    [a, { x: 30, y: 80, width: 150, height: 60 }],
    [textA, { x: 40, y: 95, width: 40, height: 20 }],
    [b, { x: 60, y: 170, width: 150, height: 60 }],
    [textB, { x: 70, y: 185, width: 40, height: 20 }],
    [above, { x: 10, y: 250, width: 120, height: 30 }],
  ]);
  const recorder = makeRecorder();
  const traced = makeTraceComposite(recorder.trace);
  const runtime = createAirRuntime({
    styleResolver: {
      styleOf: (node) => styles.get(node) || null,
      resolveTree: () => ({ styles, sideTables: {} }),
      resolveDirty: () => ({ styles, sideTables: {} }),
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        const box = boxes.get(node);
        return {
          runs: [{
            text: node.textContent,
            rect: [box.x, box.y, box.width, box.height],
            glyphs: [{ rect: [box.x, box.y, 8, box.height], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
          }],
        };
      },
    },
    renderer: recorder.renderer,
    composite: traced.composite,
    viewport: { ...VP },
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, trace: recorder.trace, snapshots: traced.snapshots };
}

test('M1511: sequential backdrops trace [snapA, blurA, bgA, textA, snapB, blurB, bgB, textB]', () => {
  const rig = createSequentialRig();
  const res = rig.runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const sequence = rig.trace
    .filter((e) => e.op === 'item' || e.op === 'snapshot' || e.op === 'present')
    .map((e) => {
      if (e.op === 'snapshot') return ['snapshot', e.nodeIds, e.itemIndices, e.blurs];
      if (e.op === 'present') return ['present', e.nodeIds];
      return ['item', e.nodeId, e.role];
    });
  assert.deepEqual(sequence, [
    ['item', 1, 'background'],
    ['item', 9, 'background'],
    ['snapshot', [10], [2], [4]],
    ['present', [10]],
    ['item', 10, 'background'],
    ['item', 101, 'glyph'],
    ['snapshot', [11], [5], [9]],
    ['present', [11]],
    ['item', 11, 'background'],
    ['item', 102, 'glyph'],
    ['item', 12, 'background'],
  ]);
  const plan = rig.snapshots[1].plan;
  assert.deepEqual(
    plan.items.map((i) => [i.kind, i.role, i.nodeId]),
    [
      [RENDER_KIND.BOX, 'background', 1],
      [RENDER_KIND.BOX, 'background', 9],
      [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur', 10],
      [RENDER_KIND.BOX, 'background', 10],
      [RENDER_KIND.GLYPH, 'glyph', 101],
      [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur', 11],
      [RENDER_KIND.BOX, 'background', 11],
      [RENDER_KIND.GLYPH, 'glyph', 102],
      [RENDER_KIND.BOX, 'background', 12],
    ],
  );
  assert.deepEqual(plan.backdropBlurs.map((b) => [b.nodeId, b.itemIndex, b.blur]), [[10, 2, 4], [11, 5, 9]]);
  for (const b of plan.backdropBlurs) {
    assert.equal(plan.items[b.itemIndex].kind, RENDER_KIND.BACKDROP_BLUR);
    assert.equal(plan.items[b.itemIndex].nodeId, b.nodeId);
  }
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0].drawItems.map((d) => d.fullIndex), [0, 1]);
  assert.deepEqual(segs[0].backdropItems.map((b) => b.itemIndex), [2]);
  assert.deepEqual(segs[1].drawItems.map((d) => d.fullIndex), [3, 4]);
  assert.deepEqual(segs[1].backdropItems.map((b) => b.itemIndex), [5]);
  assert.deepEqual(segs[2].drawItems.map((d) => d.fullIndex), [6, 7, 8]);
});

// ---------------------------------------------------------------------------
// 4. Dirty-incremental equivalence (M1493 path) with backdrop segmentation
// ---------------------------------------------------------------------------

function stateByNodeId(styles, boxes) {
  return {
    styles: new Map([...styles].map(([node, style]) => [node.nodeId, { ...style }])),
    boxes: new Map([...boxes].map(([node, box]) => [node.nodeId, { ...box }])),
  };
}

function createFreshFromState(state) {
  const fresh = createMainRig();
  const ids = new Map(Object.values(fresh.nodes).map((node) => [node.nodeId, node]));
  for (const [nodeId, style] of state.styles) {
    fresh.styles.set(ids.get(nodeId), style);
  }
  for (const [nodeId, box] of state.boxes) {
    fresh.boxes.set(ids.get(nodeId), box);
  }
  return fresh;
}

function assertBackdropTraceInvariants(trace) {
  const snapshotIdx = trace.findIndex((e) => e.op === 'snapshot');
  const presentIdx = trace.findIndex((e) => e.op === 'present');
  assert.ok(snapshotIdx >= 0 && presentIdx > snapshotIdx, `snapshot before present: ${snapshotIdx}/${presentIdx}`);
  const itemEntries = trace
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.op === 'item');
  const belowNodes = new Set([1, 2, 3]);
  for (const { event, index } of itemEntries) {
    if (belowNodes.has(event.nodeId)) {
      assert.ok(index < snapshotIdx, `below node ${event.nodeId} draws before snapshot`);
    }
    if (event.nodeId === 4 || event.nodeId === 5) {
      assert.ok(index > presentIdx, `own node ${event.nodeId} ${event.role} draws after blur present`);
    }
  }
  assert.equal(
    itemEntries.filter(({ event }) => event.kind === RENDER_KIND.BACKDROP_BLUR).length,
    0,
    'no BACKDROP_BLUR draw item ever reaches the renderer',
  );
  const firstDraw = trace.find((e) => e.op === 'draw');
  assert.deepEqual(firstDraw.items.map((i) => i.nodeId), [1, 2, 3], 'below segment redrawn completely before snapshot');
}

test('M1511 dirty-incremental: below/backdrop-own/above mutations match full recompute trace and never snapshot own paint', () => {
  const dirty = createMainRig();
  assert.equal(dirty.render(0).rendered, true);
  assert.equal(dirty.runtime.getStats().planBuilds, 1);

  const cases = [
    {
      label: 'below-backdrop color+position change',
      mutate() {
        dirty.styles.set(dirty.nodes.belowA, { bgColor: [0.2, 0.8, 0.9, 1] });
        dirty.boxes.set(dirty.nodes.belowA, { x: 30, y: 20, width: 100, height: 50 });
      },
      dirtyNode: () => dirty.nodes.belowA,
      verify(trace, snapshots) {
        const beforeSnap = trace
          .filter((e, i) => e.op === 'item' && i < trace.findIndex((x) => x.op === 'snapshot'));
        const belowA = beforeSnap.find((e) => e.nodeId === 2);
        assert.ok(belowA, 'belowA drew before snapshot');
        assert.deepEqual(belowA.rect, [30, 20, 100, 50], 'updated position reaches pre-draw segment');
        assert.ok(Math.abs(belowA.color[1] - 0.8) < 1e-6, 'updated color reaches pre-draw segment');
        assert.ok(Math.abs(belowA.color[2] - 0.9) < 1e-6);
        const planBelowA = snapshots[0].plan.items.find((i) => i.nodeId === 2 && i.kind === RENDER_KIND.BOX);
        assert.deepEqual(planBelowA.rect, [30, 20, 100, 50]);
        assert.ok(Math.abs(planBelowA.color[1] - 0.8) < 1e-6);
      },
    },
    {
      label: 'backdrop element own bg color change',
      mutate() {
        dirty.styles.set(dirty.nodes.glass, {
          ...GLASS_STYLE,
          bgColor: [0.95, 0.15, 0.15, 0.6],
        });
      },
      dirtyNode: () => dirty.nodes.glass,
      verify(trace, snapshots) {
        const presentIdx = trace.findIndex((e) => e.op === 'present');
        const ownBg = trace.find((e, i) => e.op === 'item' && e.nodeId === 4 && e.role === 'background');
        assert.ok(ownBg, 'own background drew');
        assert.ok(trace.indexOf(ownBg) > presentIdx, 'own background draws after blur present');
        assert.ok(Math.abs(ownBg.color[0] - 0.95) < 1e-6);
        assert.ok(Math.abs(ownBg.color[1] - 0.15) < 1e-6);
        const snapIdx = trace.findIndex((e) => e.op === 'snapshot');
        const ownBeforeSnap = trace.slice(0, snapIdx).filter((e) => e.op === 'item' && (e.nodeId === 4 || e.nodeId === 5));
        assert.deepEqual(ownBeforeSnap, [], 'own paint never present before snapshot');
        const glassBgPlan = snapshots[0].plan.items.find((i) => i.nodeId === 4 && i.role === 'background');
        assert.ok(snapshots[0].plan.items.indexOf(glassBgPlan) > snapshots[0].plan.backdropBlurs[0].itemIndex);
      },
    },
    {
      label: 'above-backdrop element change',
      mutate() {
        dirty.styles.set(dirty.nodes.above, { bgColor: [0.1, 0.9, 0.9, 1] });
      },
      dirtyNode: () => dirty.nodes.above,
      verify(trace) {
        const pastPres = trace.slice(trace.findIndex((e) => e.op === 'present'));
        const above = pastPres.find((e) => e.op === 'item' && e.nodeId === 6);
        assert.ok(above, 'above item drew after present');
        assert.ok(Math.abs(above.color[1] - 0.9) < 1e-6);
        const beforeSnap = trace.slice(0, trace.findIndex((e) => e.op === 'snapshot'));
        assert.equal(beforeSnap.some((e) => e.op === 'item' && e.nodeId === 6), false, 'above item never drawn before snapshot');
      },
    },
  ];

  let timestamp = 32;
  for (const entry of cases) {
    entry.mutate();
    const buildsBefore = dirty.runtime.getStats().planBuilds;
    dirty.runtime.handleDirty([{ node: entry.dirtyNode(), mask: DIRTY.STYLE }]);
    dirty.clearTrace();
    const res = dirty.render(timestamp);
    timestamp += 16;
    assert.equal(res.rendered, true, `${entry.label}: ${JSON.stringify(res)}`);
    assert.equal(dirty.runtime.getStats().planBuilds, buildsBefore + 1, `${entry.label}: dirty frame rebuilt the plan`);
    const dirtyTrace = cloneTrace(dirty.trace);
    assertBackdropTraceInvariants(dirtyTrace);
    entry.verify(dirty.trace, dirty.snapshots.slice(-1));

    const fresh = createFreshFromState(stateByNodeId(dirty.styles, dirty.boxes));
    fresh.clearTrace();
    const freshRes = fresh.render(0);
    assert.equal(freshRes.rendered, true, `${entry.label}: fresh frame rendered`);
    const freshTrace = cloneTrace(fresh.trace);
    assert.deepEqual(dirtyTrace, freshTrace, `${entry.label}: dirty frame trace equals full recompute trace`);
  }
});

// ---------------------------------------------------------------------------
// 5. Composite failure cases — fail closed, structured errors
// ---------------------------------------------------------------------------

function assertStructuredCompositeFailure(res, expectedNodeId, expectedItemIndex) {
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.phase, 'composite');
  assert.equal(res.nodeId, expectedNodeId, 'failure carries backdrop item nodeId');
  assert.equal(res.itemIndex, expectedItemIndex, 'failure carries backdrop item index');
  assert.ok(Array.isArray(res.errors) && res.errors.length >= 1, 'failure carries RenderContractError entries');
  assert.equal(res.errors[0].nodeId, expectedNodeId);
  assert.equal(res.errors[0].index, expectedItemIndex);
  assert.equal(res.errors[0].field, 'backdrop-filter');
}

function ownNodeItemEvents(trace) {
  return trace.filter((e) => e.op === 'item' && (e.nodeId === 4 || e.nodeId === 5));
}

test('M1511 fail-closed: missing composite hook or snapshot hook throws structured error and draws no own paint', () => {
  for (const label of ['no composite hook at all', 'composite hook without snapshot()']) {
    let compositeCalls = 0;
    const composite = label === 'no composite hook at all'
      ? undefined
      : { composite() { compositeCalls += 1; return { ok: true }; } };
    const rig = createMainRig({ composite });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
    assert.match(res.error, /BACKDROP_BLUR|backdrop-filter|snapshot/);
    assert.equal(rig.state.drawCalls, 0, `${label}: no renderer draw at all (no self-blur fallback)`);
    assert.equal(compositeCalls, 0, `${label}: post-draw composite fallback never runs`);
    assert.equal(rig.runtime.getStats().failedFrames, 1);
    assert.equal(rig.runtime.getDiagnostics().errorPhase, 'composite');
  }
});

test('M1511 fail-closed: throwing snapshot/present hooks surface cause, code and nodeId with no own paint drawn', () => {
  const snapshotBoom = new Error('snapshot boom M1511');
  {
    const rig = createMainRig({
      compositeOverrides: {
        snapshot() { throw snapshotBoom; },
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
    assert.equal(res.cause, snapshotBoom, 'original thrown error preserved as cause');
    assert.match(res.error, /snapshot boom M1511/);
    assert.deepEqual(ownNodeItemEvents(rig.trace), [], 'element own items never draw after snapshot failure');
    assert.equal(rig.state.drawCalls, 1, 'only the below-element segment drew');
  }
  const presentBoom = new Error('present boom M1511');
  {
    const rig = createMainRig({
      compositeOverrides: {
        present() { throw presentBoom; },
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
    assert.equal(res.cause, presentBoom);
    assert.match(res.error, /present boom M1511/);
    assert.deepEqual(ownNodeItemEvents(rig.trace), [], 'element own items never draw after present failure');
  }
});

test('M1511 fail-closed: snapshot returning null/false or { ok:false } surfaces structured error', () => {
  for (const returned of [null, false]) {
    const rig = createMainRig({
      compositeOverrides: {
        snapshot() { return returned; },
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
    assert.match(res.error, /returned (null|false)/);
    assert.deepEqual(ownNodeItemEvents(rig.trace), [], `snapshot ${String(returned)}: no own paint`);
  }

  const pipelineErr = new Error('blur stage failed M1511');
  pipelineErr.code = 'ERR_SNAPSHOT_FAIL';
  const rig = createMainRig({
    compositeOverrides: {
      snapshot() {
        return { ok: false, code: 'ERR_SNAPSHOT_FAIL', error: pipelineErr };
      },
    },
  });
  const res = rig.render(0);
  assertStructuredCompositeFailure(res, 4, 3);
  assert.equal(res.code, 'ERR_SNAPSHOT_FAIL', 'upstream failure code preserved');
  assert.equal(res.cause, pipelineErr, 'upstream error preserved as cause');
  assert.match(res.error, /blur stage failed M1511/);
  assert.deepEqual(ownNodeItemEvents(rig.trace), []);
});

test('M1511 fail-closed: present returning { ok:false } or absent present handler fails closed', () => {
  const presentErr = new Error('present result failed M1511');
  {
    const rig = createMainRig({
      compositeOverrides: {
        present() { return { ok: false, code: 'ERR_PRESENT_FAIL', error: presentErr }; },
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.equal(res.code, 'ERR_PRESENT_FAIL');
    assert.equal(res.cause, presentErr);
    assert.deepEqual(ownNodeItemEvents(rig.trace), []);
  }
  {
    const rig = createMainRig({
      compositeOverrides: {
        present() { return { ok: false, error: new Error('backdropResult failed') }; },
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.deepEqual(ownNodeItemEvents(rig.trace), []);
  }
  {
    // Snapshot returns a successful result with no present() handler while
    // composite exposes nothing to present through.
    const rig = createMainRig({
      composite: {
        snapshot() { return { ok: true }; },
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.equal(res.code, 'RENDER_CONTRACT_INVALID');
    assert.match(res.error, /present/);
    assert.deepEqual(ownNodeItemEvents(rig.trace), []);
  }
  {
    // Classic void snapshot hook plus no composite present path.
    const rig = createMainRig({
      composite: {
        snapshot() {},
      },
    });
    const res = rig.render(0);
    assertStructuredCompositeFailure(res, 4, 3);
    assert.match(res.error, /present/);
    assert.deepEqual(ownNodeItemEvents(rig.trace), []);
  }
});

test('M1511 fail-closed: composite present returning { ok:false } on the segmented backdrop path fails before own paint', () => {
  const presentErr = new Error('composite present failed M1511');
  const rig = createMainRig({
    composite: {
      snapshot() { return { ok: true }; },
      composite() { return { ok: false, code: 'ERR_COMPOSITE_PRESENT', error: presentErr }; },
    },
  });
  const res = rig.render(0);
  assertStructuredCompositeFailure(res, 4, 3);
  assert.equal(res.code, 'ERR_COMPOSITE_PRESENT');
  assert.equal(res.cause, presentErr);
  assert.deepEqual(ownNodeItemEvents(rig.trace), []);
  assert.equal(rig.state.drawCalls, 1, 'only below segment drew before present failure');
});

// ---------------------------------------------------------------------------
// 6. Non-backdrop frames keep running without composite / with post-draw hook
// ---------------------------------------------------------------------------

function createPlainRig(composite, extra = {}) {
  const child = el(2, 'DIV');
  const root = el(1, 'DIV', [child]);
  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.1, 1] }],
    [child, { bgColor: [0.8, 0.2, 0.2, 1] }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 100 }],
    [child, { x: 10, y: 10, width: 80, height: 30 }],
  ]);
  const recorder = makeRecorder();
  const runtime = createAirRuntime({
    styleResolver: {
      styleOf: (node) => styles.get(node) || null,
      resolveTree: () => ({ styles, sideTables: {} }),
      resolveDirty: () => ({ styles, sideTables: {} }),
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: recorder.renderer,
    ...(composite !== undefined ? { composite } : {}),
    viewport: { ...VP },
    now: () => 1000,
    ...extra,
  });
  runtime.init({ root });
  return { runtime, trace: recorder.trace, state: recorder.state };
}

test('M1511: non-backdrop frames still render without composite and keep post-draw composite/void semantics', () => {
  {
    const rig = createPlainRig(undefined);
    const res = rig.runtime.renderFrame(0);
    assert.equal(res.rendered, true, JSON.stringify(res));
    assert.equal(rig.state.drawCalls, 1);
    assert.equal(rig.trace.filter((e) => e.op === 'item').length, 2);
  }
  {
    let calls = 0;
    const rig = createPlainRig({ composite(ctx) { calls += 1; assert.equal(ctx.phase, undefined); } });
    const res = rig.runtime.renderFrame(0);
    assert.equal(res.rendered, true, JSON.stringify(res));
    assert.equal(calls, 1, 'non-backdrop plan still runs post-draw composite');
  }
  {
    const calls = [];
    const rig = createPlainRig({ composite(ctx) { calls.push(ctx); } });
    assert.equal(rig.runtime.renderFrame(0).rendered, true);
    assert.equal(calls.length, 1);
  }
  {
    const rig = createPlainRig({ composite() { return { ok: false, error: new Error('plain composite failed') }; } });
    const res = rig.runtime.renderFrame(0);
    assert.equal(res.rendered, false);
    assert.equal(res.phase, 'composite');
    assert.equal(res.error, 'plain composite failed');
  }
});
