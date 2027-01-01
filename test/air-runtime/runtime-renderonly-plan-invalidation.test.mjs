// M1400 regression: AIR1 webgl2-3d segmented backdrop mode redraws the shared canvas
// every frame (`renderOnly` frame path) while the virtual HUD occasionally changes.
// A clean render-only frame may reuse the cached render plan instead of calling
// buildRenderPlan again, but that reuse must be gated on style/layout/text dirty
// state being clean and on the remaining paint inputs (viewport, sticky scroll,
// side tables, resource map) being unchanged. A HUD timer write (`3:00` -> `2:59`)
// or a class-driven restyle must never show a stale frame-1 plan until an input event.
// Pure Node; no Chrome. Helpers are self-contained in this file.
//
// Kernel-only runtime: the fixture binds the committed unified core
// `crates/audit-core/dist/audit_core.wasm` (ABI 5) as `renderPlanCore` and
// serves 128-word StyleRecord v2 rows through the resolver.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  getStyleRecordV2Interner,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_FILTER_KIND,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const VIEWPORT = { width: 400, height: 200, dpr: 1 };

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function f32Color(color) {
  return color.map((v) => Math.fround(v));
}

function paintRow(fields, { bgColor, color, backdropRef, imageRef } = {}) {
  const row = encodeStyleRecordV2(fields);
  if (bgColor) {
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(bgColor[0]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(bgColor[1]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(bgColor[2]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(bgColor[3]);
  }
  if (color) {
    row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(color[0]);
    row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(color[1]);
    row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(color[2]);
    row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(color[3]);
  }
  if (backdropRef !== undefined) row[SIDE_TABLE_REF_WORD.backdropFilters] = backdropRef;
  if (imageRef !== undefined) row[SIDE_TABLE_REF_WORD.images] = imageRef;
  return row;
}

function createHudRig(options = {}) {
  const initialText = options.initialText || '3:00';
  const withImage = options.withImage === true;
  const textNode = { nodeType: 3, nodeId: 20, textContent: initialText };
  const hud = { nodeType: 1, nodeId: 10, tagName: 'DIV', className: 'hud', childNodes: [textNode] };
  const panel = { nodeType: 1, nodeId: 30, tagName: 'DIV', className: 'panel', childNodes: [] };
  const rootChildren = withImage ? [] : [panel, hud];
  let imgNode = null;
  if (withImage) {
    imgNode = { nodeType: 1, nodeId: 40, tagName: 'IMG', attributes: new Map([['src', 'logo.png']]), childNodes: [] };
    rootChildren.push(imgNode, panel, hud);
  }
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: rootChildren };
  textNode.parentNode = hud;
  hud.parentNode = root;
  panel.parentNode = root;
  if (imgNode) imgNode.parentNode = root;

  const hudStyle = { bgColor: [0.1, 0.1, 0.14, 0.9], color: [1, 1, 1, 1], fontSize: 20, lineHeight: 24 };
  const tables = createSideTables();
  tables.backdropFilters.push({
    steps: [{
      kind: SIDE_V2_FILTER_KIND.blur,
      value: 6,
      resourceId: 0,
      shadowRef: 0,
      offsetX: 0,
      offsetY: 0,
      blur: 0,
      color: [0, 0, 0, 0],
    }],
  });
  if (withImage) {
    tables.images.push({
      resourceId: 1,
      intrinsicWidth: 32,
      intrinsicHeight: 32,
      objectFit: 1,
      objectPositionX: { kind: 1, keyword: 5, unit: 0, value: 0 },
      objectPositionY: { kind: 1, keyword: 5, unit: 0, value: 0 },
    });
    getStyleRecordV2Interner(tables).resources.set('logo.png', 1);
  }
  const rows = new Map([
    [root, paintRow({ display: 'block', width: VIEWPORT.width, height: VIEWPORT.height }, { bgColor: [0.04, 0.05, 0.08, 1] })],
    [panel, paintRow({ display: 'block', width: VIEWPORT.width, height: 120 }, { backdropRef: 1 })],
    [hud, paintRow(
      { display: 'block', width: VIEWPORT.width, height: 40, fontSize: 20, lineHeight: '24px' },
      { bgColor: hudStyle.bgColor, color: hudStyle.color },
    )],
  ]);
  if (imgNode) rows.set(imgNode, paintRow({ display: 'block', width: 32, height: 32 }, { imageRef: 1 }));

  const boxes = new Map();
  const layoutHints = [];
  function textWidthOf(text) {
    return Math.max(1, [...String(text ?? '')].length * 10);
  }
  function layoutBoxes() {
    const textWidth = textWidthOf(textNode.textContent);
    boxes.set(root, { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, contentW: VIEWPORT.width });
    boxes.set(panel, { x: 0, y: 0, width: VIEWPORT.width, height: 120, contentW: VIEWPORT.width });
    boxes.set(hud, { x: 0, y: 120, width: VIEWPORT.width, height: 40, contentW: VIEWPORT.width });
    boxes.set(textNode, { x: 8, y: 130, width: textWidth, height: 24 });
    if (imgNode) boxes.set(imgNode, { x: 320, y: 10, width: 32, height: 32 });
    return boxes;
  }

  const viewport = options.viewport || { width: VIEWPORT.width, height: VIEWPORT.height, dpr: VIEWPORT.dpr };
  const resourceMap = options.resourceMap || (withImage ? { 'logo.png': { page: 3, uv: [0, 0, 1, 1] } } : undefined);
  const clock = { value: 1000 };
  const log = {
    resolveTree: 0,
    resolveDirty: [],
    layoutTree: 0,
    textLayout: 0,
    layoutText: 0,
    drawPlan: 0,
    beginFrame: 0,
    endFrame: 0,
    upload: 0,
    snapshot: 0,
    composite: 0,
  };
  const draws = [];
  const composites = [];
  const snapshots = [];
  const published = [];

  const styleResolver = {
    styleOf: (node) => rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null),
    resolveTree: () => {
      log.resolveTree += 1;
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    resolveDirty: (records) => {
      log.resolveDirty.push(Array.isArray(records) ? records.slice() : records);
      return {
        styles: null,
        stylesV2: rows,
        sideTables: tables,
        sideTablesV2: tables,
        recomputedNodes: Array.isArray(records) ? records.map((r) => r && r.node).filter(Boolean) : [...rows.keys()],
        recomputedCount: rows.size,
      };
    },
    getStyleRecordV2: (node, pseudo) => {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null);
    },
    getStyleRecordV2SideTables: () => tables,
  };
  if (options.withBoxExtras === true) {
    styleResolver.getBoxExtras = () => null;
  }

  const layoutEngine = {
    layoutTree(rootNode, ctx) {
      log.layoutTree += 1;
      const dirtyNodes = ctx && ctx.dirtyNodes;
      layoutHints.push(Array.isArray(dirtyNodes) ? dirtyNodes.slice() : dirtyNodes);
      return { nodes: layoutBoxes() };
    },
  };

  const fontEngine = {
    layoutTree() {
      log.textLayout += 1;
    },
    measureText(text) {
      return { width: textWidthOf(text), height: 24 };
    },
    layoutText(node) {
      log.layoutText += 1;
      if (!node || node.nodeType !== 3) return null;
      const text = String(node.textContent ?? '');
      const box = boxes.get(node) || { x: 0, y: 0, width: textWidthOf(text), height: 24 };
      const glyphs = [];
      for (let i = 0; i < text.length; i += 1) {
        glyphs.push({ rect: [box.x + i * 10, box.y + 4, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 });
      }
      return { runs: [{ text, rect: [box.x, box.y, box.width, box.height], glyphs }] };
    },
  };

  const renderer = {
    beginFrame() {
      log.beginFrame += 1;
    },
    drawPlan(input, packed, ctx) {
      log.drawPlan += 1;
      draws.push({ input, packed, ctx });
      return { drawCalls: 1, textureUploads: 1, drawMs: 0.5, instanceCount: input.count };
    },
    endFrame() {
      log.endFrame += 1;
    },
  };

  const textureManager = {
    sync() {
      log.upload += 1;
      return { textureUploads: 1, uploadMs: 0.25 };
    },
  };

  const composite = {
    snapshot(ctx) {
      log.snapshot += 1;
      snapshots.push(ctx);
      return undefined;
    },
    composite(ctx) {
      log.composite += 1;
      composites.push(ctx);
    },
  };

  const deps = {
    renderPlanCore: CORE_BINDING,
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    textureManager,
    composite,
    viewport,
    now: () => {
      clock.value += 1.5;
      return clock.value;
    },
    publishDiagnostics: (snap) => {
      published.push(snap);
    },
  };
  if (resourceMap !== undefined) deps.resourceMap = resourceMap;

  const runtime = createAirRuntime(deps);
  const rig = {
    runtime,
    deps,
    root,
    hud,
    panel,
    textNode,
    imgNode,
    rows,
    boxes,
    viewport,
    resourceMap,
    log,
    draws,
    composites,
    snapshots,
    published,
    layoutHints,
    hudStyle,
    init: () => runtime.init({ root }),
    render: (timestamp = 16) => runtime.renderFrame(timestamp),
  };
  return rig;
}

function compositePlansOfFrame(rig, fromIndex) {
  return rig.composites.slice(fromIndex).map((ctx) => ctx.plan);
}

function frameDraws(rig, fromIndex) {
  return rig.draws.slice(fromIndex);
}

function textOfPlan(plan) {
  assert.ok(plan && Array.isArray(plan.textRuns), 'expected a render plan with textRuns');
  return plan.textRuns.map((run) => run.text);
}

function glyphItemsOf(plan) {
  return plan.items.filter((item) => item.kind === RENDER_KIND.GLYPH);
}

function imageItemsOf(plan) {
  return plan.items.filter((item) => item.kind === RENDER_KIND.TEXTURE_QUAD && item.role === 'image');
}

function hudBackgroundItem(plan) {
  return plan.items.find((item) => (
    item.kind === RENDER_KIND.BOX
    && item.nodeId === 10
    && item.role !== 'border'
    && Array.isArray(item.color)
  ));
}

test('render-only redraw emits updated HUD timer text after a direct textContent change (segmented backdrop path)', () => {
  const rig = createHudRig();
  rig.init();
  const first = rig.render(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(first.renderOnly, false);
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 0);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.log.textLayout, 1);
  const baseLayoutText = rig.log.layoutText;
  assert.ok(baseLayoutText >= 1, 'the kernel build queried the text provider on the build frame');
  assert.equal(rig.log.resolveTree, 1);

  // Segmented backdrop mode: the backdrop item is present and the composite hook
  // reads the full plan (pre-draw snapshot split, not a single legacy draw).
  const firstFrameComposites = rig.composites.slice();
  assert.equal(firstFrameComposites.length, 1, 'one backdrop segment present per frame');
  assert.ok(firstFrameComposites[0].backdropItems.length >= 1, 'backdrop-blur item reached the segmented composite');
  assert.equal(rig.snapshots.length, 1);
  assert.equal(rig.draws.length, 2, 'backdrop split draws before and after the backdrop run');
  assert.deepEqual(textOfPlan(firstFrameComposites[0].plan), ['3:00']);
  assert.equal(glyphItemsOf(firstFrameComposites[0].plan).length, 4, '3:00 emits four glyph quads');
  const firstTrailingDraw = rig.draws[1];
  assert.deepEqual(firstTrailingDraw.input.textRuns.map((run) => run.text), ['3:00']);

  // Timer tick under a pending pure-WebGL redraw request: only the HUD text node
  // changes, with no dirty record queued for it.
  const request = rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  assert.equal(request.renderOnly, true);
  rig.textNode.textContent = '2:59';
  const drawsBefore = rig.draws.length;
  const compositesBefore = rig.composites.length;
  const second = rig.render(32);

  assert.equal(second.rendered, true, second.error || 'timer frame failed');
  assert.equal(second.renderOnly, false, 'HUD text change must escalate out of the paint-only path and rebuild');
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'stale frame-1 plan must not be reused after the text change');
  assert.equal(stats.planReuses, 0);
  assert.equal(rig.log.layoutTree, 2, 'text change invalidates layout');
  assert.equal(rig.log.textLayout, 2);
  assert.ok(rig.log.layoutText > baseLayoutText, 'text provider runs again for the updated label');
  const tickLayoutText = rig.log.layoutText;
  assert.equal(rig.log.resolveTree, 1, 'text-only change does not re-resolve the full style tree');
  assert.equal(rig.log.resolveDirty.length, 1);
  assert.equal(rig.log.resolveDirty[0].includes(rig.textNode), true, 'changed text node is the dirty hint');
  const lastHints = rig.layoutHints[rig.layoutHints.length - 1];
  assert.equal(lastHints.includes(rig.textNode), true, 'changed text node is the layout dirty hint');

  const secondComposites = compositePlansOfFrame(rig, compositesBefore);
  assert.equal(secondComposites.length, 1);
  assert.deepEqual(textOfPlan(secondComposites[0]), ['2:59'], 'composite plan carries the updated timer text');
  assert.equal(glyphItemsOf(secondComposites[0]).length, 4);
  const secondDraws = frameDraws(rig, drawsBefore);
  assert.equal(secondDraws.length, 2);
  assert.deepEqual(secondDraws[1].input.textRuns.map((run) => run.text), ['2:59'], 'trailing segment draw carries 2:59');

  // A following clean redraw reuses the refreshed cache (never the pre-tick plan)
  // and still redraws every segment.
  const reuseDraws = rig.draws.length;
  const reuseComposites = rig.composites.length;
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const third = rig.render(48);
  assert.equal(third.rendered, true, third.error || 'clean redraw after tick failed');
  assert.equal(third.renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'clean redraw reuses the refreshed plan');
  assert.equal(stats.planReuses, 1);
  assert.equal(rig.log.layoutTree, 2);
  assert.equal(rig.log.textLayout, 2);
  assert.equal(rig.log.layoutText, tickLayoutText, 'clean redraw does not regenerate text runs');
  assert.deepEqual(textOfPlan(compositePlansOfFrame(rig, reuseComposites)[0]), ['2:59']);
  assert.deepEqual(frameDraws(rig, reuseDraws)[1].input.textRuns.map((run) => run.text), ['2:59']);
});

test('HUD score 0 -> 1000 updates the emitted text-run width and glyph quads', () => {
  const rig = createHudRig({ initialText: '0' });
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  const firstComposites = rig.composites.slice();
  assert.deepEqual(textOfPlan(firstComposites[0].plan), ['0']);
  assert.equal(firstComposites[0].plan.textRuns[0].rect[2], 10, 'single glyph run width is 10');
  assert.equal(glyphItemsOf(firstComposites[0].plan).length, 1);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  rig.textNode.textContent = '1000';
  const compositesBefore = rig.composites.length;
  const second = rig.render(32);
  assert.equal(second.rendered, true, second.error || 'score frame failed');
  assert.equal(second.renderOnly, false);
  const plan = compositePlansOfFrame(rig, compositesBefore)[0];
  assert.deepEqual(textOfPlan(plan), ['1000']);
  assert.equal(plan.textRuns[0].rect[2], 40, 'run width follows the updated 4-digit score');
  const glyphs = glyphItemsOf(plan);
  assert.equal(glyphs.length, 4);
  assert.deepEqual(glyphs.map((item) => item.rect[0]), [8, 18, 28, 38], 'glyph quads advance across the widened label');
  const stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 0);
});

test('HUD class-driven restyle with a pending render-only request rebuilds style/layout and emits the new plan', () => {
  const rig = createHudRig();
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  const firstPlan = rig.composites[rig.composites.length - 1].plan;
  assert.deepEqual(hudBackgroundItem(firstPlan).color, f32Color(rig.hudStyle.bgColor));

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  // Class change: the host updates the class attribute and the resolved style
  // map for the HUD element, then flushes a CLASS dirty record while the
  // render-only request is still pending.
  rig.hud.className = 'hud alert';
  const alertStyle = { ...rig.hudStyle, bgColor: [0.8, 0.1, 0.1, 1] };
  rig.rows.set(rig.hud, paintRow(
    { display: 'block', width: VIEWPORT.width, height: 40, fontSize: 20, lineHeight: '24px' },
    { bgColor: alertStyle.bgColor, color: alertStyle.color },
  ));
  rig.runtime.handleDirty([{ node: rig.hud, mask: DIRTY.CLASS }]);

  const compositesBefore = rig.composites.length;
  const drawsBefore = rig.draws.length;
  const second = rig.render(32);
  assert.equal(second.rendered, true, second.error || 'class frame failed');
  assert.equal(second.renderOnly, false, 'pending class dirty work absorbs the render-only request');
  const stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 0);
  assert.equal(rig.log.resolveDirty.length, 1);
  assert.equal(rig.log.resolveDirty[0].length, 1);
  assert.equal(rig.log.resolveDirty[0][0].node, rig.hud);
  assert.equal(rig.log.resolveDirty[0][0].mask, DIRTY.CLASS);
  assert.equal(rig.log.layoutTree, 2);

  const plan = compositePlansOfFrame(rig, compositesBefore)[0];
  assert.deepEqual(hudBackgroundItem(plan).color, f32Color(alertStyle.bgColor), 'restyled HUD color reaches the rebuilt plan');
  const secondDraws = frameDraws(rig, drawsBefore);
  const hudDrawColor = secondDraws
    .flatMap((entry) => entry.input.items)
    .find((item) => item.kind === RENDER_KIND.BOX && item.nodeId === 10 && item.role !== 'border' && Array.isArray(item.color));
  assert.deepEqual(hudDrawColor.color, f32Color(alertStyle.bgColor), 'restyled HUD color reaches the segmented draw input');
});

test('clean pure WebGL redraw frames reuse the cached plan instead of growing buildRenderPlan calls', () => {
  const rig = createHudRig();
  rig.init();
  const first = rig.render(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  const firstPlan = rig.composites[0].plan;
  const firstTexts = textOfPlan(firstPlan);
  const firstInstanceBytes = Array.from(rig.composites[0].packed.buffer.subarray(0, rig.composites[0].packed.floatLength));
  const firstSegmentItems = rig.draws.map((entry) => entry.input.items.map((item) => item.kind));
  const baseLayoutText = rig.log.layoutText;
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 0);

  // Four consecutive clean render-only redraw frames: buildRenderPlan, layout and
  // text layout counts stay flat while draws/uploads/composites keep running.
  for (let i = 1; i <= 4; i += 1) {
    const drawsBefore = rig.draws.length;
    const compositesBefore = rig.composites.length;
    const snapshotsBefore = rig.snapshots.length;
    const uploadsBefore = rig.log.upload;
    const request = rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
    assert.equal(request.accepted, true);
    const res = rig.render(16 + i * 16);
    assert.equal(res.rendered, true, res.error || `redraw frame ${i} failed`);
    assert.equal(res.renderOnly, true, `redraw frame ${i} is render-only`);
    stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, 1, `redraw frame ${i} must not call buildRenderPlan again`);
    assert.equal(stats.planReuses, i, `redraw frame ${i} reuses the cached plan`);
    assert.equal(rig.log.layoutTree, 1, 'layout does not run on clean redraws');
    assert.equal(rig.log.textLayout, 1, 'text layout does not run on clean redraws');
    assert.equal(rig.log.layoutText, baseLayoutText, 'text runs are not regenerated on clean redraws');
    assert.equal(rig.log.resolveTree, 1);
    assert.equal(rig.log.resolveDirty.length, 0);
    assert.equal(rig.log.upload, uploadsBefore + 1, 'texture sync still runs every frame');
    assert.equal(rig.snapshots.length, snapshotsBefore + 1, 'backdrop snapshot still runs every frame');
    const newDraws = frameDraws(rig, drawsBefore);
    assert.equal(newDraws.length, 2, 'segmented draw still runs every frame');
    assert.deepEqual(newDraws.map((entry) => entry.input.items.map((item) => item.kind)), firstSegmentItems);
    const newPlans = compositePlansOfFrame(rig, compositesBefore);
    assert.equal(newPlans.length, 1);
    assert.deepEqual(textOfPlan(newPlans[0]), firstTexts);
    assert.deepEqual(
      Array.from(rig.composites[compositesBefore].packed.buffer.subarray(0, rig.composites[compositesBefore].packed.floatLength)),
      firstInstanceBytes,
      'packed instances are byte-identical across reused frames',
    );
    assert.notEqual(newDraws[0].input.items, rig.draws[0].input.items, 'each frame receives a fresh item array');
  }

  stats = rig.runtime.getStats();
  assert.equal(stats.renderedFrames, 5);
  assert.equal(stats.renderOnlyFrames, 4);
  assert.equal(stats.renderOnlyDirty, false);

  // Invalidation after a burst of cache hits: the HUD tick still rebuilds and
  // updated text lands; the next clean redraws reuse the refreshed plan again.
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  rig.textNode.textContent = '2:59';
  const tickComposites = rig.composites.length;
  const tick = rig.render(112);
  assert.equal(tick.rendered, true, tick.error || 'tick frame failed');
  assert.equal(tick.renderOnly, false);
  assert.deepEqual(textOfPlan(compositePlansOfFrame(rig, tickComposites)[0]), ['2:59']);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 4);

  for (let i = 1; i <= 2; i += 1) {
    rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
    const res = rig.render(112 + i * 16);
    assert.equal(res.rendered, true);
    assert.equal(res.renderOnly, true);
    stats = rig.runtime.getStats();
    assert.equal(stats.planBuilds, 2);
    assert.equal(stats.planReuses, 4 + i);
  }
  assert.deepEqual(textOfPlan(rig.composites[rig.composites.length - 1].plan), ['2:59']);
});

test('cached plan is invalidated when the viewport changes even on a render-only request', () => {
  const rig = createHudRig();
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const reused = rig.render(32);
  assert.equal(reused.renderOnly, true);
  assert.equal(rig.runtime.getStats().planReuses, 1);
  assert.equal(rig.runtime.getStats().planBuilds, 1);

  rig.viewport.width = 520;
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const resizedComposites = rig.composites.length;
  const resized = rig.render(48);
  assert.equal(resized.rendered, true, resized.error || 'resized frame failed');
  assert.equal(resized.renderOnly, true, 'viewport change alone keeps the layout-skipping path');
  const stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'viewport change invalidates the cached plan');
  assert.equal(stats.planReuses, 1);
  const resizedPlan = compositePlansOfFrame(rig, resizedComposites)[0];
  assert.equal(resizedPlan.viewport.width, 520, 'rebuilt plan uses the new viewport');
  assert.equal(resizedPlan.viewport.height, VIEWPORT.height);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const clean = rig.render(64);
  assert.equal(clean.rendered, true);
  assert.equal(clean.renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 2);
  assert.equal(rig.runtime.getStats().planReuses, 2);
});

test('in-place resource map swaps invalidate the cached plan on render-only frames', () => {
  const rig = createHudRig({ withImage: true });
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  let plan = rig.composites[rig.composites.length - 1].plan;
  assert.equal(imageItemsOf(plan).length, 1);
  assert.equal(imageItemsOf(plan)[0].texOrAtlasPage, 3);
  assert.deepEqual(imageItemsOf(plan)[0].uvRect, [0, 0, 1, 1]);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const reused = rig.render(32);
  assert.equal(reused.renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 1);
  assert.equal(rig.runtime.getStats().planReuses, 1);

  // Resource entry replaced in place; no dirty record and no style/layout change.
  rig.resourceMap['logo.png'] = { page: 7, uv: [0.25, 0.25, 0.75, 0.75] };
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const swappedComposites = rig.composites.length;
  const swapped = rig.render(48);
  assert.equal(swapped.rendered, true, swapped.error || 'resource swap frame failed');
  assert.equal(swapped.renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 2, 'changed resource map signature rebuilds the plan');
  assert.equal(rig.runtime.getStats().planReuses, 1);
  plan = compositePlansOfFrame(rig, swappedComposites)[0];
  const item = imageItemsOf(plan)[0];
  assert.equal(item.texOrAtlasPage, 7, 'rebuilt plan uses the swapped page');
  assert.deepEqual(item.uvRect, [0.25, 0.25, 0.75, 0.75], 'rebuilt plan uses the swapped uv rect');

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const clean = rig.render(64);
  assert.equal(clean.rendered, true);
  assert.equal(clean.renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 2);
  assert.equal(rig.runtime.getStats().planReuses, 2);
});

test('per-frame paint providers keep the rebuild path so their output is never cached', () => {
  const rig = createHudRig({ withBoxExtras: true });
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  assert.equal(rig.runtime.getStats().planBuilds, 1);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const second = rig.render(32);
  assert.equal(second.rendered, true);
  assert.equal(second.renderOnly, true, 'render-only frame still skips style/layout');
  assert.equal(rig.runtime.getStats().planBuilds, 2, 'dynamic provider keeps rebuilding the plan');
  assert.equal(rig.runtime.getStats().planReuses, 0);
  assert.equal(rig.log.layoutTree, 1, 'layout stays skipped on the provider-backed render-only frame');
});

// M1400 review fix (P1-1): provider identity is part of the cache key. Replacing
// deps.fontEngine between frames without a dirty record must refuse reuse and
// rebuild from the new provider; an unchanged provider still hits the cache.
test('replacing deps.fontEngine between clean render-only frames rejects cache reuse and emits the new provider output', () => {
  const rig = createHudRig();
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  let plan = rig.composites[rig.composites.length - 1].plan;
  assert.equal(glyphItemsOf(plan).length, 4);
  assert.deepEqual(glyphItemsOf(plan).map((item) => item.rect[0]), [8, 18, 28, 38]);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  assert.equal(rig.render(32).renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 1);
  assert.equal(rig.runtime.getStats().planReuses, 1, 'unchanged provider hits the cache');

  const altGlyphXs = [9, 20];
  rig.deps.fontEngine = {
    layoutTree() {},
    measureText(text) {
      return { width: [...String(text ?? '')].length * 30, height: 24 };
    },
    layoutText(node) {
      if (!node || node.nodeType !== 3) return null;
      const box = rig.boxes.get(node) || { x: 8, y: 130, width: 40, height: 24 };
      return {
        runs: [{
          text: String(node.textContent ?? ''),
          rect: [box.x, box.y, 24, 24],
          glyphs: altGlyphXs.map((x) => ({ rect: [x, box.y + 2, 6, 12], uvs: [0, 0, 0.05, 1], textureRef: 2 })),
        }],
      };
    },
  };
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const swappedComposites = rig.composites.length;
  const swapped = rig.render(48);
  assert.equal(swapped.rendered, true, swapped.error || 'swapped fontEngine frame failed');
  assert.equal(swapped.renderOnly, true, 'render-only rebuild consumes the swapped provider without relayout');
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2, 'changed fontEngine identity rejects cached-plan reuse');
  assert.equal(stats.planReuses, 1);
  assert.equal(rig.log.layoutTree, 1, 'provider swap on a render-only frame skips layout');
  plan = compositePlansOfFrame(rig, swappedComposites)[0];
  const swappedGlyphs = glyphItemsOf(plan);
  assert.equal(swappedGlyphs.length, 2, 'plan emits the new provider glyph count');
  assert.deepEqual(swappedGlyphs.map((item) => item.rect[0]), altGlyphXs, 'glyph rects come from the new provider');
  assert.equal(swappedGlyphs[0].textureRef, 2, 'glyph texture ref comes from the new provider');
  assert.deepEqual(plan.textRuns.map((run) => run.rect[2]), [24], 'text run width comes from the new provider');

  // The new provider is stable again: clean render-only frames reuse the new cache.
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const again = rig.render(64);
  assert.equal(again.rendered, true, again.error || 'post-swap clean redraw failed');
  assert.equal(again.renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 2);
  assert.equal(glyphItemsOf(rig.composites[rig.composites.length - 1].plan).length, 2);
});

test('replacing layoutEngine, textLayout or measureText identities also rejects clean-plan reuse', () => {
  const rig = createHudRig();
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  assert.equal(rig.render(32).renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 1);
  assert.equal(rig.runtime.getStats().planReuses, 1);

  // layoutEngine identity: clean render-only frame rebuilds instead of reusing;
  // the next real layout pass uses the rebound engine.
  let engineCalls = 0;
  rig.deps.layoutEngine = {
    layoutTree() {
      engineCalls += 1;
      return { nodes: rig.boxes };
    },
  };
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const afterLayoutSwap = rig.render(48);
  assert.equal(afterLayoutSwap.rendered, true, afterLayoutSwap.error || 'layoutEngine swap frame failed');
  assert.equal(afterLayoutSwap.renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, 2, 'layoutEngine identity change rejects reuse');
  assert.equal(rig.runtime.getStats().planReuses, 1);
  assert.equal(engineCalls, 0, 'render-only rebuild skips layout');
  rig.runtime.handleDirty([{ node: rig.root, mask: DIRTY.STYLE }]);
  assert.equal(rig.render(64).rendered, true);
  assert.equal(engineCalls, 1, 'later layout pass uses the rebound layoutEngine');
  assert.equal(rig.log.layoutTree, 1, 'original engine hook is not called after the swap');

  // textLayout identity change: render-only frame rebuilds; later layout pass would
  // call the rebound hook (verified by a follow-up layout frame).
  let textLayoutCalls = 0;
  rig.deps.textLayout = () => {
    textLayoutCalls += 1;
  };
  const beforeTextSwap = rig.runtime.getStats();
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const afterTextSwap = rig.render(80);
  assert.equal(afterTextSwap.rendered, true, afterTextSwap.error || 'textLayout swap frame failed');
  assert.equal(afterTextSwap.renderOnly, true);
  const statsAfterTextSwap = rig.runtime.getStats();
  assert.equal(statsAfterTextSwap.planBuilds, beforeTextSwap.planBuilds + 1, 'textLayout identity change rejects reuse');
  assert.equal(statsAfterTextSwap.planReuses, beforeTextSwap.planReuses);
  assert.equal(textLayoutCalls, 0, 'render-only rebuild skips the text layout hook');
  rig.runtime.handleDirty([{ node: rig.root, mask: DIRTY.STYLE }]);
  assert.equal(rig.render(96).rendered, true);
  assert.equal(textLayoutCalls, 1, 'later layout pass calls the rebound textLayout hook');

  // measureText identity change.
  rig.deps.measureText = (text) => ({ width: [...String(text ?? '')].length * 12, height: 24 });
  const beforeMeasureSwap = rig.runtime.getStats();
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const afterMeasureSwap = rig.render(112);
  assert.equal(afterMeasureSwap.rendered, true, afterMeasureSwap.error || 'measureText swap frame failed');
  assert.equal(afterMeasureSwap.renderOnly, true);
  const statsAfterMeasureSwap = rig.runtime.getStats();
  assert.equal(statsAfterMeasureSwap.planBuilds, beforeMeasureSwap.planBuilds + 1, 'measureText identity change rejects reuse');
  assert.equal(statsAfterMeasureSwap.planReuses, beforeMeasureSwap.planReuses);

  // Stable providers again: clean redraw reuses the rebuilt plan.
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const clean = rig.render(128);
  assert.equal(clean.rendered, true, clean.error || 'post-swap clean redraw failed');
  assert.equal(clean.renderOnly, true);
  assert.equal(rig.runtime.getStats().planBuilds, statsAfterMeasureSwap.planBuilds);
  assert.equal(rig.runtime.getStats().planReuses, statsAfterMeasureSwap.planReuses + 1);
});

// M1400 review fix (P1-2): any SVG resource resolver on resourceMap (svgResourceOf /
// getSvgResource) can change emitted SVG quads behind the same map object without a
// dirty record, so it disables clean-plan reuse entirely; plain maps keep signature reuse.
test('resourceMap SVG resolver disables clean-plan reuse on render-only frames', () => {
  const rig = createHudRig({ withImage: true });
  rig.resourceMap.svgResourceOf = () => null;
  rig.init();
  assert.equal(rig.render(16).rendered, true);
  assert.equal(rig.runtime.getStats().planBuilds, 1);
  assert.equal(rig.runtime.getStats().planReuses, 0);

  for (let i = 1; i <= 3; i += 1) {
    rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
    const res = rig.render(16 + i * 16);
    assert.equal(res.rendered, true, res.error || `svg resolver frame ${i} failed`);
    assert.equal(res.renderOnly, true);
    const stats = rig.runtime.getStats();
    assert.equal(stats.planReuses, 0, `svg resolver frame ${i} must not reuse the cached plan`);
    assert.equal(stats.planBuilds, 1 + i, `svg resolver frame ${i} rebuilds the plan`);
    assert.equal(rig.log.layoutTree, 1, 'style/layout stays skipped on the render-only frame');
  }

  delete rig.resourceMap.svgResourceOf;
  rig.resourceMap.getSvgResource = () => null;
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  assert.equal(rig.render(80).rendered, true);
  assert.equal(rig.runtime.getStats().planReuses, 0, 'getSvgResource resolver also disables reuse');
  assert.equal(rig.runtime.getStats().planBuilds, 5);

  // Without any SVG resolver the same image-bearing map reuses on clean frames and
  // still invalidates on an in-place resource swap through the signature check.
  const plainRig = createHudRig({ withImage: true });
  plainRig.init();
  assert.equal(plainRig.render(16).rendered, true);
  plainRig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  assert.equal(plainRig.render(32).renderOnly, true);
  assert.equal(plainRig.runtime.getStats().planBuilds, 1);
  assert.equal(plainRig.runtime.getStats().planReuses, 1);
  plainRig.resourceMap['logo.png'] = { page: 9, uv: [0.5, 0.5, 0.75, 0.75] };
  plainRig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const swappedComposites = plainRig.composites.length;
  assert.equal(plainRig.render(48).rendered, true);
  assert.equal(plainRig.runtime.getStats().planBuilds, 2);
  assert.equal(plainRig.runtime.getStats().planReuses, 1);
  const item = imageItemsOf(compositePlansOfFrame(plainRig, swappedComposites)[0])[0];
  assert.equal(item.texOrAtlasPage, 9, 'plain resource map swap still rebuilds with the new page');
  assert.deepEqual(item.uvRect, [0.5, 0.5, 0.75, 0.75]);
});
