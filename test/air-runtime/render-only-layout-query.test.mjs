import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DIRTY,
} from '../../src/air-contracts/vnode-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  getStyleRecordV2Interner,
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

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

function paintRow(fields, { bgColor, color, radius, imageRef, gradientRef } = {}) {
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
  if (radius !== undefined) {
    const r = Array.isArray(radius) ? radius : [radius, radius, radius, radius];
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(r[0]);
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT] = f32Word(r[1]);
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT] = f32Word(r[2]);
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT] = f32Word(r[3]);
  }
  if (imageRef !== undefined) row[SIDE_TABLE_REF_WORD.images] = imageRef;
  if (gradientRef !== undefined) row[SIDE_TABLE_REF_WORD.gradients] = gradientRef;
  return row;
}

function gradientRow() {
  return {
    angle: { unit: 1, value: 90 },
    center: { x: { unit: 2, value: 50 }, y: { unit: 2, value: 50 } },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    kind: 1,
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: [
      { color: [1, 0, 0, 1], offset: { unit: 2, value: 0 } },
      { color: [0, 0, 1, 1], offset: { unit: 2, value: 100 } },
    ],
  };
}

function gradientLayerRow(gradientRef) {
  return {
    layers: [{
      attachment: 1,
      clip: 1,
      color: [0, 0, 0, 0],
      gradientRef,
      imageRef: 0,
      kind: 2,
      origin: 2,
      positionX: { keyword: 0, kind: 2, unit: 2, value: 0 },
      positionY: { keyword: 0, kind: 2, unit: 2, value: 0 },
      repeatX: 1,
      repeatY: 1,
      sizeKind: 1,
      sizeX: { unit: 0, value: 0 },
      sizeY: { unit: 0, value: 0 },
    }],
  };
}

function createFakeHost() {
  const requested = [];
  const cancelled = [];
  let next = 1;
  return {
    requested,
    cancelled,
    requestFrame(cb) {
      const handle = next++;
      requested.push({ handle, cb });
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
    },
    flush(timestamp) {
      const entry = requested.shift();
      if (!entry) throw new Error('no pending frame');
      entry.cb(timestamp);
      return entry.handle;
    },
  };
}

function createRig(options = {}) {
  let clock = 1000;
  const textNode = { nodeType: 3, nodeId: 20, textContent: 'Score 10' };
  const childNode = { nodeType: 1, nodeId: 11, tagName: 'DIV', childNodes: [textNode] };
  const imgNode = { nodeType: 1, nodeId: 12, tagName: 'IMG', attributes: new Map([['src', 'logo.png']]), childNodes: [] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [childNode, imgNode] };
  textNode.parentNode = childNode;
  childNode.parentNode = root;
  imgNode.parentNode = root;

  const tables = createSideTables();
  tables.gradients.push(gradientRow());
  tables.backgroundLayers.push(gradientLayerRow(1));
  tables.images.push({
    resourceId: 1,
    intrinsicWidth: 32,
    intrinsicHeight: 32,
    objectFit: 1,
    objectPositionX: { kind: 1, keyword: 5, unit: 0, value: 0 },
    objectPositionY: { kind: 1, keyword: 5, unit: 0, value: 0 },
  });
  getStyleRecordV2Interner(tables).resources.set('logo.png', 1);

  const rows = new Map([
    [root, paintRow({ display: 'block', width: 200, height: 120 }, { bgColor: [0.1, 0.1, 0.2, 1], radius: 4, gradientRef: 1 })],
    [childNode, paintRow({ display: 'block', width: 80, height: 24 }, { bgColor: [0.8, 0.2, 0.2, 1], color: [1, 1, 1, 1] })],
    [imgNode, paintRow({ display: 'block', width: 32, height: 32 }, { imageRef: 1 })],
  ]);
  const boxes = options.boxes || new Map([
    [root, { x: 0, y: 0, width: 200, height: 120, contentW: 196 }],
    [childNode, { x: 10, y: 10, width: 80, height: 24, contentW: 78 }],
    [textNode, { x: 12, y: 14, width: 60, height: 16 }],
    [imgNode, { x: 10, y: 50, width: 32, height: 32 }],
  ]);
  const resourceMap = options.resourceMap || { 'logo.png': { page: 3, uv: [0, 0, 1, 1] } };
  const uploadState = { textureUploads: 2, uploadMs: 0.25 };
  const log = {
    resolveTree: 0,
    resolveDirty: [],
    layoutTree: 0,
    textLayout: 0,
    drawPlan: 0,
    beginFrame: 0,
    endFrame: 0,
    upload: 0,
    composite: 0,
    published: [],
  };
  const frames = [];
  const drawHook = { fn: options.onDrawPlan || null };

  const styleResolver = {
    styleOf: (node) => rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null),
    resolveTree(node, ctx) {
      log.resolveTree += 1;
      log.lastResolveTree = { node, ctx };
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    resolveDirty(nodes, ctx) {
      log.resolveDirty.push(Array.isArray(nodes) ? nodes.slice() : nodes);
      log.lastResolveDirtyCtx = ctx;
      return {
        styles: null,
        stylesV2: rows,
        sideTables: tables,
        sideTablesV2: tables,
        recomputedNodes: Array.isArray(nodes) ? nodes.map((r) => r && r.node).filter(Boolean) : [...rows.keys()],
        recomputedCount: rows.size,
      };
    },
    getStyleRecordV2(node, pseudo) {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null);
    },
    getStyleRecordV2SideTables() {
      return tables;
    },
  };
  const layoutEngine = {
    layoutTree(rootNode, ctx) {
      log.layoutTree += 1;
      log.lastLayoutCtx = ctx;
      if (options.layoutTree) return options.layoutTree(rootNode, ctx, { boxes, rows, log });
      return { nodes: boxes };
    },
  };
  if (typeof options.layoutEngineLayoutOf === 'function') {
    layoutEngine.layoutOf = (node) => options.layoutEngineLayoutOf(node, { boxes });
  }
  const fontEngine = {
    layoutTree() {
      log.textLayout += 1;
    },
    measureText: (text) => ({ width: text.length * 7, height: 16 }),
    layoutText(node) {
      if (!node || node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [12, 14, 60, 16],
          glyphs: [
            { rect: [12, 14, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 },
            { rect: [20, 14, 8, 16], uvs: [0.1, 0, 0.2, 1], textureRef: 1 },
          ],
        }],
      };
    },
  };
  const renderer = {
    beginFrame() {
      log.beginFrame += 1;
    },
    drawPlan(input, packed, ctx) {
      log.drawPlan += 1;
      frames.push(input);
      if (typeof options.onDrawPlan === 'function') options.onDrawPlan(input, { rig, packed, ctx, log });
      if (drawHook.fn) drawHook.fn(input, { rig, packed, ctx, log });
      return { drawCalls: 2, textureUploads: 1, drawMs: 0.5, nonBlankAlphaRatio: 0.25, instanceCount: input.count };
    },
    endFrame() {
      log.endFrame += 1;
    },
  };
  const textureManager = {
    sync(plan, ctx) {
      log.upload += 1;
      log.lastUploadCtx = ctx;
      return { textureUploads: uploadState.textureUploads, uploadMs: uploadState.uploadMs };
    },
  };
  const composite = {
    composite() {
      log.composite += 1;
    },
  };
  const host = options.manual ? null : createFakeHost();

  const deps = {
    renderPlanCore: CORE_BINDING,
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    textureManager,
    composite,
    resourceMap,
    viewport: { width: 320, height: 240, dpr: 1 },
    now: () => {
      clock += 1.5;
      return clock;
    },
    publishDiagnostics: (snap) => {
      log.published.push(snap);
    },
    ...(options.deps || {}),
  };
  if (host) {
    deps.requestFrame = (cb) => host.requestFrame(cb);
    deps.cancelFrame = (handle) => host.cancelFrame(handle);
  }

  const rig = {
    runtime: null,
    root,
    childNode,
    textNode,
    imgNode,
    rows,
    boxes,
    sideTables: tables,
    resourceMap,
    uploadState,
    drawHook,
    log,
    frames,
    host,
    published: log.published,
  };
  rig.runtime = createAirRuntime(deps);
  rig.init = () => rig.runtime.init({ root: rig.root });
  rig.render = (timestamp = 1) => rig.runtime.renderFrame(timestamp);
  return rig;
}

function imageItems(frame) {
  return frame.items.filter((item) => item.kind === RENDER_KIND.TEXTURE_QUAD && item.nodeId === 12 && item.role === 'image');
}

function boxItemsOf(frame, nodeId) {
  return frame.items.filter((item) => item.kind === RENDER_KIND.BOX && item.nodeId === nodeId);
}

test('init result exposes getLayoutBox and layoutBoxes, empty before the first layout pass', () => {
  const rig = createRig({ manual: true });
  assert.equal(typeof rig.runtime.getLayoutBox, 'function');
  assert.equal(typeof rig.runtime.layoutBoxes, 'function');
  assert.equal(typeof rig.runtime.markRenderOnlyDirty, 'function');
  assert.equal(typeof rig.runtime.invalidateRenderOnly, 'function');

  const initResult = rig.init();
  assert.equal(initResult.mounted, true);
  assert.equal(typeof initResult.getLayoutBox, 'function', 'init result carries getLayoutBox');
  assert.equal(typeof initResult.layoutBoxes, 'function', 'init result carries layoutBoxes');
  assert.equal(initResult.getLayoutBox(rig.root), null, 'no layout pass has run yet');
  const empty = initResult.layoutBoxes();
  assert.ok(empty instanceof Map);
  assert.equal(empty.size, 0);
});

test('getLayoutBox returns normalized {x,y,w,h,contentW} boxes after the first frame', () => {
  const rig = createRig({ manual: true });
  const initResult = rig.init();
  const res = rig.render(1);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  assert.equal(res.renderOnly, false);
  assert.equal(rig.log.layoutTree, 1);

  assert.deepEqual(initResult.getLayoutBox(rig.root), { x: 0, y: 0, w: 200, h: 120, contentW: 196 });
  assert.deepEqual(initResult.getLayoutBox(rig.childNode), { x: 10, y: 10, w: 80, h: 24, contentW: 78 });
  assert.deepEqual(initResult.getLayoutBox(rig.textNode), { x: 12, y: 14, w: 60, h: 16, contentW: null });
  assert.deepEqual(initResult.getLayoutBox(rig.imgNode), { x: 10, y: 50, w: 32, h: 32, contentW: null });
  assert.equal(initResult.getLayoutBox({ nodeId: 999 }), null, 'unknown node has no box');
  assert.equal(initResult.getLayoutBox(null), null);
  assert.equal(initResult.getLayoutBox(undefined), null);

  const boxes = initResult.layoutBoxes();
  assert.ok(boxes instanceof Map);
  assert.equal(boxes.size, 4);
  for (const node of [rig.root, rig.childNode, rig.textNode, rig.imgNode]) {
    assert.deepEqual(boxes.get(node), initResult.getLayoutBox(node));
  }
  for (const [node, box] of boxes) {
    assert.equal(box.x, rig.boxes.get(node).x);
    assert.equal(box.y, rig.boxes.get(node).y);
    assert.equal(box.w, rig.boxes.get(node).width);
    assert.equal(box.h, rig.boxes.get(node).height);
  }
});

test('layout box query matches the drawn render plan rects for boxes, text runs and image quads', () => {
  const rig = createRig({ manual: true });
  rig.init();
  const res = rig.render(1);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  const frame = rig.frames[0];

  for (const node of [rig.root, rig.childNode, rig.imgNode]) {
    const box = rig.runtime.getLayoutBox(node);
    const drawn = frame.items.filter((item) => item.nodeId === node.nodeId);
    assert.ok(drawn.length > 0, `node ${node.nodeId} emits at least one drawn item`);
    for (const item of drawn) {
      assert.deepEqual(item.rect, [box.x, box.y, box.w, box.h], `drawn ${item.role} rect matches getLayoutBox for node ${node.nodeId}`);
    }
  }
  for (const entry of frame.boxes) {
    const box = rig.runtime.getLayoutBox(rig.childNode);
    assert.equal(entry.nodeId, rig.childNode.nodeId);
    assert.deepEqual(entry.rect, [box.x, box.y, box.w, box.h]);
  }

  const textBox = rig.runtime.getLayoutBox(rig.textNode);
  assert.equal(frame.textRuns.length, 1);
  assert.deepEqual(frame.textRuns[0].rect, [textBox.x, textBox.y, textBox.w, textBox.h], 'text run rect equals the text layout box');
  const glyphs = frame.items.filter((item) => item.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 2);
  assert.deepEqual(glyphs[0].rect, [textBox.x, textBox.y, 8, 16]);

  const imageBox = rig.runtime.getLayoutBox(rig.imgNode);
  const images = imageItems(frame);
  assert.equal(images.length, 1);
  assert.deepEqual(images[0].rect, [imageBox.x, imageBox.y, imageBox.w, imageBox.h], 'image quad rect equals the image layout box');
});

test('markRenderOnlyDirty rebuilds the plan and redraws while skipping style, layout and text layout', () => {
  const rig = createRig({ manual: true });
  rig.init();
  const first = rig.render(1);
  assert.equal(first.rendered, true, first.error || 'frame failed');
  assert.equal(rig.log.resolveTree, 1);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.log.textLayout, 1);

  const req1 = rig.runtime.markRenderOnlyDirty('overlay-paint');
  assert.deepEqual(req1, { accepted: true, renderOnly: true, scheduled: true });
  const req2 = rig.runtime.invalidateRenderOnly('overlay-paint-2');
  assert.deepEqual(req2, { accepted: true, renderOnly: true, scheduled: false }, 'alias coalesces through the same scheduler');

  const second = rig.render(2);
  assert.equal(second.rendered, true, second.error || 'render-only frame failed');
  assert.equal(second.renderOnly, true);
  assert.equal(second.layoutMs, null, 'render-only frame reports unmeasured layoutMs');
  assert.equal(typeof second.buildMs, 'number');
  assert.equal(typeof second.frameMs, 'number');

  assert.equal(rig.log.resolveTree, 1, 'resolveTree is not re-run');
  assert.equal(rig.log.resolveDirty.length, 0, 'resolveDirty is not called');
  assert.equal(rig.log.layoutTree, 1, 'layoutTree is not re-run');
  assert.equal(rig.log.textLayout, 1, 'textLayout hook is not re-run');
  assert.equal(rig.log.drawPlan, 2);
  assert.equal(rig.log.upload, 2);
  assert.equal(rig.log.beginFrame, 2);
  assert.equal(rig.log.endFrame, 2);
  assert.equal(rig.log.composite, 2);
  assert.equal(rig.published.length, 2);

  assert.notEqual(rig.frames[1], rig.frames[0], 'drawPlan receives a freshly rebuilt plan');
  assert.notEqual(rig.frames[1].items, rig.frames[0].items, 'render plan items are rebuilt on render-only frames');
  assert.deepEqual(rig.frames[1].items, rig.frames[0].items, 'rebuilt plan is deterministic');
  assert.equal(rig.frames[1].count, rig.frames[0].count);

  const snap = rig.published[1];
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 1, 'render-only frame does not increment layoutCount');
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.equal(typeof snap.lastFrame.buildMs, 'number');
  assert.equal(typeof snap.lastFrame.frameMs, 'number');
  assert.equal(snap.lastFrame.instanceCount, rig.frames[1].count);
  assert.equal(snap.ready, true);

  const stats = rig.runtime.getStats();
  assert.equal(stats.renderedFrames, 2);
  assert.equal(stats.renderOnlyFrames, 1);
  assert.equal(stats.renderOnlyRequests, 2);
  assert.equal(stats.renderOnlyDirty, false);
  assert.equal(stats.frameCount, 2);
  assert.equal(stats.layoutCount, 1);
});

test('render-only frame packet is byte-identical to the prior frame and keeps gradTable stable', () => {
  const rig = createRig({ manual: true });
  rig.init();
  assert.equal(rig.render(1).rendered, true);
  const first = rig.frames[0];
  const firstTable = first.gradTable;
  assert.ok(firstTable, 'rig scene carries a gradient table');
  assert.ok(first.instances.length > 0);

  rig.runtime.markRenderOnlyDirty();
  const res = rig.render(2);
  assert.equal(res.rendered, true, res.error || 'render-only frame failed');
  assert.equal(res.renderOnly, true);
  const second = rig.frames[1];

  assert.deepEqual(Array.from(second.instances), Array.from(first.instances), 'packed instance buffer is identical');
  assert.equal(second.count, first.count);
  assert.deepEqual(second.items, first.items);
  assert.equal(second.gradTable, firstTable, 'gradient table descriptor is reused');
  assert.equal(second.gradTable.data, firstTable.data, 'gradient backing array is reused');
  assert.equal(second.gradTable.version, firstTable.version, 'identical stops do not bump gradTable version');
  assert.equal(rig.log.layoutTree, 1);
});

test('consecutive render-only frames never re-run style or layout passes', () => {
  const rig = createRig({ manual: true });
  rig.init();
  assert.equal(rig.render(1).rendered, true);
  for (let i = 2; i <= 5; i++) {
    const req = rig.runtime.markRenderOnlyDirty();
    assert.equal(req.accepted, true);
    const res = rig.render(i);
    assert.equal(res.rendered, true, res.error || `render-only frame ${i} failed`);
    assert.equal(res.renderOnly, true);
    assert.equal(rig.log.resolveTree, 1);
    assert.equal(rig.log.resolveDirty.length, 0);
    assert.equal(rig.log.layoutTree, 1);
    assert.equal(rig.log.textLayout, 1);
    assert.equal(rig.log.drawPlan, i);
    assert.equal(rig.log.upload, i);
    const snap = rig.published[rig.published.length - 1];
    assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
    assert.equal(snap.frameCount, i);
    assert.equal(snap.layoutCount, 1);
  }
  const stats = rig.runtime.getStats();
  assert.equal(stats.renderOnlyFrames, 4);
  assert.equal(stats.renderOnlyRequests, 4);
  assert.equal(stats.renderOnlyDirty, false);
});

test('clean shortcut works after a render-only frame and schedules nothing', () => {
  const rig = createRig({ manual: true });
  rig.init();
  assert.equal(rig.render(1).rendered, true);
  rig.runtime.markRenderOnlyDirty();
  assert.equal(rig.render(2).renderOnly, true);
  const drawsBefore = rig.log.drawPlan;
  const publishedBefore = rig.published.length;
  const clean = rig.render(3);
  assert.deepEqual(clean, { rendered: false, reason: 'clean' });
  assert.equal(rig.log.drawPlan, drawsBefore);
  assert.equal(rig.published.length, publishedBefore);
  assert.equal(rig.runtime.scheduler.isPending(), false);
  assert.equal(rig.runtime.getStats().frameCount, 2);
});

test('full dirty records still relayout after a render-only frame and refresh boxes and drawn rects', () => {
  const rig = createRig({ manual: true });
  rig.init();
  assert.equal(rig.render(1).renderOnly, false);
  rig.runtime.markRenderOnlyDirty();
  assert.equal(rig.render(2).renderOnly, true);
  assert.equal(rig.log.layoutTree, 1);

  rig.rows.set(rig.childNode, paintRow({ display: 'block', width: 100, height: 28 }, { bgColor: [0.2, 0.9, 0.3, 1], color: [1, 1, 1, 1] }));
  rig.boxes.set(rig.childNode, { x: 20, y: 30, width: 100, height: 28, contentW: 96 });
  rig.boxes.set(rig.textNode, { x: 22, y: 34, width: 70, height: 16 });
  rig.runtime.handleDirty([{ node: rig.childNode, mask: DIRTY.STYLE }]);
  const full = rig.render(3);
  assert.equal(full.rendered, true, full.error || 'dirty frame failed');
  assert.equal(full.renderOnly, false, 'full dirty frame is not render-only');
  assert.equal(rig.log.resolveDirty.length, 1);
  assert.equal(rig.log.layoutTree, 2);
  assert.equal(rig.log.textLayout, 2);
  assert.equal(typeof full.layoutMs, 'number');
  assert.deepEqual(rig.runtime.getLayoutBox(rig.childNode), { x: 20, y: 30, w: 100, h: 28, contentW: 96 });
  assert.deepEqual(rig.runtime.getLayoutBox(rig.textNode), { x: 22, y: 34, w: 70, h: 16, contentW: null });
  assert.equal(rig.runtime.layoutBoxes().get(rig.childNode).w, 100);

  const thirdFrame = rig.frames[2];
  for (const item of boxItemsOf(thirdFrame, rig.childNode.nodeId)) {
    assert.deepEqual(item.rect, [20, 30, 100, 28]);
  }
  const childColorItem = boxItemsOf(thirdFrame, rig.childNode.nodeId).find((item) => item.role !== 'border');
  assert.ok(childColorItem, 'child box item emitted');
  assert.deepEqual(childColorItem.color, f32Color([0.2, 0.9, 0.3, 1]), 'updated style reaches the rebuilt plan');

  rig.runtime.markRenderOnlyDirty();
  const after = rig.render(4);
  assert.equal(after.renderOnly, true);
  assert.equal(rig.log.layoutTree, 2, 'render-only after relayout keeps layout skipped');
  assert.deepEqual(rig.runtime.getLayoutBox(rig.childNode), { x: 20, y: 30, w: 100, h: 28, contentW: 96 });
  for (const item of boxItemsOf(rig.frames[3], rig.childNode.nodeId)) {
    assert.deepEqual(item.rect, [20, 30, 100, 28]);
  }
});

test('render-only requests are absorbed by pending full dirty in both orders without narrowing masks', () => {
  const rig = createRig({ manual: true });
  rig.init();
  assert.equal(rig.render(1).rendered, true);

  rig.runtime.handleDirty([{ node: rig.childNode, mask: DIRTY.STYLE }]);
  rig.runtime.markRenderOnlyDirty();
  const dirtyThenRenderOnly = rig.render(2);
  assert.equal(dirtyThenRenderOnly.rendered, true);
  assert.equal(dirtyThenRenderOnly.renderOnly, false, 'pending full dirty wins over render-only');
  assert.equal(rig.log.resolveDirty.length, 1);
  assert.equal(rig.log.resolveDirty[0][0].mask, DIRTY.STYLE);
  assert.equal(rig.log.layoutTree, 2);
  assert.equal(rig.runtime.getStats().renderOnlyRequests, 1);
  assert.equal(rig.runtime.getStats().renderOnlyFrames, 0);
  assert.equal(rig.runtime.getStats().renderOnlyDirty, false);

  rig.runtime.markRenderOnlyDirty();
  rig.runtime.handleDirty([{ node: rig.childNode, mask: DIRTY.CLASS }]);
  const renderOnlyThenDirty = rig.render(3);
  assert.equal(renderOnlyThenDirty.rendered, true);
  assert.equal(renderOnlyThenDirty.renderOnly, false, 'full dirty queued after render-only still relayouts');
  assert.equal(rig.log.resolveDirty.length, 2);
  assert.equal(rig.log.resolveDirty[1][0].mask, DIRTY.CLASS);
  assert.equal(rig.log.layoutTree, 3);

  rig.runtime.markRenderOnlyDirty();
  const renderOnly = rig.render(4);
  assert.equal(renderOnly.renderOnly, true);
  assert.equal(rig.log.layoutTree, 3, 'layout stays skipped once no full dirty remains');
  assert.equal(validateDiagnosticsSnapshot(rig.runtime.getDiagnostics()).ok, true);
});

test('markRenderOnlyDirty integrates with scheduler coalescing, reasons and host-driven frames', () => {
  const rig = createRig();
  rig.init();
  assert.equal(rig.host.requested.length, 1, 'mount schedules one host frame');
  rig.host.flush(1);
  assert.equal(rig.log.resolveTree, 1);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.log.drawPlan, 1);

  const req = rig.runtime.markRenderOnlyDirty('overlay-redraw');
  assert.deepEqual(req, { accepted: true, renderOnly: true, scheduled: true });
  assert.equal(rig.host.requested.length, 1, 'render-only request asks the host for one frame');
  const coalesced = rig.runtime.markRenderOnlyDirty('overlay-redraw-2');
  assert.deepEqual(coalesced, { accepted: true, renderOnly: true, scheduled: false });
  assert.equal(rig.host.requested.length, 1, 'second render-only request coalesces into the pending frame');
  assert.equal(rig.runtime.scheduler.getStats().coalesced, 1);
  assert.equal(rig.runtime.scheduler.getStats().lastReason, 'overlay-redraw-2');

  rig.host.flush(2);
  assert.equal(rig.host.requested.length, 0);
  assert.equal(rig.log.resolveTree, 1);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.log.drawPlan, 2);
  assert.equal(rig.runtime.scheduler.getStats().framesExecuted, 2);
  const snap = rig.published[1];
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 1);

  const requestsAfter = rig.host.requested.length;
  assert.deepEqual(rig.render(3), { rendered: false, reason: 'clean' });
  assert.equal(rig.host.requested.length, requestsAfter, 'clean frame schedules no host callback');

  rig.runtime.handleDirty([{ node: rig.childNode, mask: DIRTY.STYLE }]);
  assert.equal(rig.runtime.scheduler.getStats().lastReason, 'dirty', 'existing handleDirty reason unchanged');
  rig.host.flush(4);
  assert.equal(rig.log.resolveDirty.length, 1);
  assert.equal(rig.log.layoutTree, 2);
});

test('render-only request raised during an in-flight frame survives to the next frame', () => {
  let armed = false;
  const rig = createRig({
    manual: true,
    onDrawPlan() {
      if (!armed) return;
      armed = false;
      rig.runtime.markRenderOnlyDirty('mid-frame');
    },
  });
  rig.init();
  assert.equal(rig.render(1).rendered, true);

  armed = true;
  rig.runtime.markRenderOnlyDirty('first');
  const second = rig.render(2);
  assert.equal(second.rendered, true);
  assert.equal(second.renderOnly, true);
  assert.equal(rig.runtime.getStats().renderOnlyDirty, true, 'mid-frame request stays pending after frame success');
  assert.equal(rig.runtime.scheduler.isPending(), true);
  assert.equal(armed, false);

  const third = rig.render(3);
  assert.equal(third.rendered, true);
  assert.equal(third.renderOnly, true);
  assert.equal(rig.log.drawPlan, 3);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.runtime.getStats().renderOnlyDirty, false);
  assert.equal(rig.runtime.getStats().renderOnlyFrames, 2);
  assert.equal(rig.runtime.scheduler.isPending(), false);
  assert.deepEqual(rig.render(4), { rendered: false, reason: 'clean' });
});

test('failed render-only frame is fail-closed, preserves the request and retry relayouts', () => {
  let explode = false;
  const rig = createRig({
    manual: true,
    onDrawPlan() {
      if (explode) throw new Error('draw exploded');
    },
  });
  rig.init();
  assert.equal(rig.render(1).rendered, true);

  explode = true;
  rig.runtime.markRenderOnlyDirty();
  const failed = rig.render(2);
  assert.equal(failed.rendered, false);
  assert.equal(failed.phase, 'draw');
  assert.equal(failed.error, 'draw exploded');
  const failedSnap = rig.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(failedSnap).ok, true);
  assert.equal(failedSnap.error, 'draw exploded');
  assert.equal(failedSnap.errorCount, 1);
  assert.equal(failedSnap.frameCount, 1, 'failed frame is not counted');
  assert.equal(rig.runtime.getStats().renderOnlyFrames, 0);
  assert.equal(rig.runtime.getStats().renderOnlyDirty, true, 'render-only request is preserved for retry');

  explode = false;
  const retry = rig.render(3);
  assert.equal(retry.rendered, true, retry.error || 'retry frame failed');
  assert.equal(retry.renderOnly, false, 'retry after failure conservatively relayouts');
  assert.equal(rig.log.layoutTree, 2);
  assert.equal(rig.log.drawPlan, 3);
  assert.equal(rig.published[rig.published.length - 1].frameCount, 2);
  assert.equal(validateDiagnosticsSnapshot(rig.runtime.getDiagnostics()).ok, true);
  assert.equal(rig.runtime.getStats().renderOnlyDirty, false);

  rig.runtime.markRenderOnlyDirty();
  const renderOnlyAgain = rig.render(4);
  assert.equal(renderOnlyAgain.renderOnly, true);
  assert.equal(rig.log.layoutTree, 2, 'layout resumes being skipped after recovery');
});

test('render-only falls back to a layout pass when no layoutOf source exists', () => {
  const rig = createRig({
    manual: true,
    layoutTree: () => null,
  });
  rig.init();
  const first = rig.render(1);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(first.renderOnly, false);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.runtime.getLayoutBox(rig.root), null);
  assert.equal(rig.runtime.layoutBoxes().size, 0);

  rig.runtime.markRenderOnlyDirty();
  const second = rig.render(2);
  assert.equal(second.rendered, true, second.error || 'second frame failed');
  assert.equal(second.renderOnly, false, 'without layout boxes the frame cannot skip layout');
  assert.equal(rig.log.layoutTree, 2);
  assert.equal(rig.runtime.getStats().renderOnlyFrames, 0);
  assert.equal(rig.runtime.getStats().renderOnlyDirty, false);
  assert.equal(validateDiagnosticsSnapshot(rig.runtime.getDiagnostics()).ok, true);
});

test('custom textLayout hook is skipped on render-only frames and runs on layout frames', () => {
  const hookCalls = [];
  const rig = createRig({
    manual: true,
    deps: {
      textLayout: (root, ctx) => {
        hookCalls.push({ root, ctx });
      },
    },
  });
  rig.init();
  assert.equal(rig.render(1).rendered, true);
  assert.equal(hookCalls.length, 1);
  assert.equal(typeof hookCalls[0].ctx.layoutOf, 'function');
  assert.equal(hookCalls[0].root, rig.root);

  rig.runtime.markRenderOnlyDirty();
  assert.equal(rig.render(2).renderOnly, true);
  assert.equal(hookCalls.length, 1, 'textLayout hook is part of the skipped layout pass');

  rig.runtime.handleDirty([{ node: rig.childNode, mask: DIRTY.STYLE }]);
  assert.equal(rig.render(3).renderOnly, false);
  assert.equal(hookCalls.length, 2);
});

test('closure layoutOf boxes normalize arrays, views and {left,top}, skip throwing nodes, and copy on read', () => {
  const rawBoxes = new Map();
  let throwNode = null;
  const rig = createRig({
    manual: true,
    layoutTree: () => {
      rawBoxes.set(rig.root, { left: 1, top: 2, width: 30, height: 40, contentW: 25 });
      rawBoxes.set(rig.childNode, [5, 6, 7, 8]);
      rawBoxes.set(rig.textNode, new Float32Array([9, 10, 11, 12]));
      rawBoxes.set(rig.imgNode, null);
      return {
        layoutOf(node) {
          if (node === throwNode) throw new Error('box lookup failed');
          return rawBoxes.get(node) ?? null;
        },
      };
    },
  });
  rig.init();
  const res = rig.render(1);
  assert.equal(res.rendered, true, res.error || 'frame failed');

  assert.deepEqual(rig.runtime.getLayoutBox(rig.root), { x: 1, y: 2, w: 30, h: 40, contentW: 25 });
  assert.deepEqual(rig.runtime.getLayoutBox(rig.childNode), { x: 5, y: 6, w: 7, h: 8, contentW: null });
  assert.deepEqual(rig.runtime.getLayoutBox(rig.textNode), { x: 9, y: 10, w: 11, h: 12, contentW: null });
  assert.equal(rig.runtime.getLayoutBox(rig.imgNode), null, 'null layout value yields null box');

  const boxes = rig.runtime.layoutBoxes();
  assert.equal(boxes.size, 3, 'nodes without a usable box are omitted');
  assert.equal(boxes.has(rig.imgNode), false);
  assert.deepEqual(boxes.get(rig.root), { x: 1, y: 2, w: 30, h: 40, contentW: 25 });

  const mutated = rig.runtime.getLayoutBox(rig.root);
  mutated.x = 999;
  assert.equal(rig.runtime.getLayoutBox(rig.root).x, 1, 'getLayoutBox returns a fresh copy');
  boxes.get(rig.root).w = 777;
  boxes.delete(rig.textNode);
  const fresh = rig.runtime.layoutBoxes();
  assert.equal(fresh.get(rig.root).w, 30, 'layoutBoxes snapshots are isolated from caller mutation');
  assert.equal(fresh.has(rig.textNode), true);

  throwNode = rig.childNode;
  assert.equal(rig.runtime.getLayoutBox(rig.childNode), null, 'throwing layoutOf yields null instead of throwing');
  const partial = rig.runtime.layoutBoxes();
  assert.equal(partial.has(rig.childNode), false);
  assert.equal(partial.size, 2);
  throwNode = null;
});

test('plain object layout results keyed by nodeId expose boxes through both queries and drawing', () => {
  const plain = createRig({
    manual: true,
    layoutTree: () => ({
      boxes: {
        1: { x: 0, y: 0, width: 200, height: 120 },
        11: { x: 5, y: 5, width: 50, height: 20 },
      },
    }),
  });
  plain.init();
  assert.equal(plain.render(1).rendered, true);
  assert.deepEqual(plain.runtime.getLayoutBox(plain.root), { x: 0, y: 0, w: 200, h: 120, contentW: null });
  assert.deepEqual(plain.runtime.getLayoutBox(plain.childNode), { x: 5, y: 5, w: 50, h: 20, contentW: null });
  assert.equal(plain.runtime.getLayoutBox(plain.textNode), null, 'nodeId without an entry has no box');
  const plainBoxes = plain.runtime.layoutBoxes();
  assert.equal(plainBoxes.size, 2);
  assert.equal(plainBoxes.has(plain.childNode), true);
  const childItems = boxItemsOf(plain.frames[0], plain.childNode.nodeId);
  assert.ok(childItems.length > 0);
  assert.deepEqual(childItems[0].rect, [5, 5, 50, 20], 'drawn box uses the plain-object layout source');
});

test('deps.layoutOf takes precedence over the layoutTree result and drives both queries and drawing', () => {
  const injectedBoxes = new Map();
  const ignoredResultMap = new Map();
  const holder = { rig: null };
  const injectedRig = createRig({
    manual: true,
    layoutTree: () => {
      ignoredResultMap.set(holder.rig.root, { x: 99, y: 99, width: 99, height: 99 });
      ignoredResultMap.set(holder.rig.imgNode, { x: 4, y: 4, width: 8, height: 8 });
      return { nodes: ignoredResultMap };
    },
    deps: {
      layoutOf: (node) => injectedBoxes.get(node) ?? null,
    },
  });
  holder.rig = injectedRig;
  injectedBoxes.set(injectedRig.root, { x: 1, y: 1, w: 100, h: 50 });
  injectedBoxes.set(injectedRig.childNode, { x: 2, y: 2, w: 10, h: 10 });

  const initResult = injectedRig.init();
  const res = injectedRig.render(1);
  assert.equal(res.rendered, true, res.error || 'frame failed');

  assert.deepEqual(initResult.getLayoutBox(injectedRig.root), { x: 1, y: 1, w: 100, h: 50, contentW: null }, 'injected deps.layoutOf wins');
  assert.deepEqual(initResult.getLayoutBox(injectedRig.childNode), { x: 2, y: 2, w: 10, h: 10, contentW: null });
  assert.equal(initResult.getLayoutBox(injectedRig.imgNode), null, 'ignored result Map entry is not exposed');
  const boxes = initResult.layoutBoxes();
  assert.equal(boxes.size, 2, 'subtree walk via injected layoutOf');
  assert.equal(boxes.has(injectedRig.root), true);
  assert.equal(boxes.has(injectedRig.imgNode), false);
  for (const node of [injectedRig.root, injectedRig.childNode]) {
    const box = initResult.getLayoutBox(node);
    const items = injectedRig.frames[0].items.filter((item) => item.nodeId === node.nodeId);
    assert.ok(items.length > 0, `node ${node.nodeId} draws with the injected layoutOf`);
    for (const item of items) {
      assert.deepEqual(item.rect, [box.x, box.y, box.w, box.h], 'drawn rects use the injected layoutOf');
    }
  }
  for (const entry of injectedRig.frames[0].boxes) {
    assert.deepEqual(entry.rect, [2, 2, 10, 10]);
  }
});

test('adopted layout Map refreshes on layout and stays unchanged across render-only frames', () => {
  const mapA = new Map();
  const mapB = new Map();
  let active = mapA;
  const rig = createRig({
    manual: true,
    layoutTree: () => {
      mapA.set(rig.root, { x: 0, y: 0, w: 200, h: 120 });
      mapA.set(rig.childNode, { x: 1, y: 2, w: 30, h: 40 });
      mapB.set(rig.root, { x: 0, y: 0, w: 200, h: 120 });
      mapB.set(rig.childNode, { x: 11, y: 12, w: 30, h: 40 });
      mapB.set(rig.textNode, { x: 13, y: 14, w: 50, h: 16 });
      return { nodes: active };
    },
  });
  rig.init();
  assert.equal(rig.render(1).rendered, true);
  let boxes = rig.runtime.layoutBoxes();
  assert.equal(boxes.size, 2);
  assert.deepEqual(boxes.get(rig.childNode), { x: 1, y: 2, w: 30, h: 40, contentW: null });
  assert.equal(rig.runtime.getLayoutBox(rig.textNode), null);

  active = mapB;
  rig.runtime.handleDirty([{ node: rig.root, mask: DIRTY.STYLE }]);
  assert.equal(rig.render(2).renderOnly, false);
  boxes = rig.runtime.layoutBoxes();
  assert.equal(boxes.size, 3);
  assert.deepEqual(boxes.get(rig.childNode), { x: 11, y: 12, w: 30, h: 40, contentW: null });
  assert.deepEqual(rig.runtime.getLayoutBox(rig.textNode), { x: 13, y: 14, w: 50, h: 16, contentW: null });

  rig.runtime.markRenderOnlyDirty();
  assert.equal(rig.render(3).renderOnly, true);
  assert.equal(rig.log.layoutTree, 2);
  assert.deepEqual(rig.runtime.layoutBoxes(), boxes, 'boxes are unchanged on render-only frames');
  assert.deepEqual(rig.runtime.getLayoutBox(rig.childNode), { x: 11, y: 12, w: 30, h: 40, contentW: null });
});

test('markRenderOnlyDirty is rejected before init and coalesces behind the pending mount frame', () => {
  const rig = createRig();
  assert.deepEqual(rig.runtime.markRenderOnlyDirty('early'), { accepted: false, renderOnly: true, scheduled: false });
  assert.equal(rig.host.requested.length, 0, 'pre-init request schedules nothing');
  assert.equal(rig.runtime.getStats().renderOnlyRequests, 0);
  assert.deepEqual(rig.runtime.getLayoutBox(rig.root), null);
  assert.deepEqual(rig.runtime.renderFrame(1), { rendered: false, reason: 'not-mounted' });

  rig.init();
  assert.equal(rig.host.requested.length, 1, 'mount frame pending');
  assert.deepEqual(rig.runtime.markRenderOnlyDirty(), { accepted: true, renderOnly: true, scheduled: false }, 'coalesced behind mount');
  assert.equal(rig.host.requested.length, 1);
  rig.host.flush(2);
  assert.equal(rig.log.resolveTree, 1, 'mount frame still runs full style resolution');
  assert.equal(rig.log.layoutTree, 1, 'mount frame still runs layout');
  assert.equal(rig.log.drawPlan, 1);
  assert.equal(rig.runtime.getStats().renderOnlyFrames, 0, 'mount frame is not render-only');
  assert.equal(rig.runtime.getStats().renderOnlyDirty, false, 'pending render-only request is consumed by the full frame');
  const snap = rig.published[0];
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 1);
  assert.deepEqual(rig.render(3), { rendered: false, reason: 'clean' });
});

test('manual scheduler mode pending/takePending integration for render-only frames', () => {
  const rig = createRig({ manual: true });
  rig.init();
  assert.equal(rig.runtime.scheduler.isPending(), true, 'mount marks scheduler pending in manual mode');
  assert.deepEqual(rig.runtime.markRenderOnlyDirty('manual-1'), { accepted: true, renderOnly: true, scheduled: false });
  assert.equal(rig.runtime.scheduler.getStats().scheduled, 1);
  assert.equal(rig.runtime.scheduler.getStats().coalesced, 1);
  assert.equal(rig.render(1).renderOnly, false);
  assert.equal(rig.runtime.scheduler.isPending(), false);
  assert.equal(rig.runtime.scheduler.getStats().framesExecuted, 0, 'direct renderFrame claims the pending request');

  assert.deepEqual(rig.runtime.markRenderOnlyDirty('manual-2'), { accepted: true, renderOnly: true, scheduled: true });
  assert.equal(rig.runtime.scheduler.isPending(), true);
  assert.equal(rig.runtime.scheduler.getStats().lastReason, 'manual-2');
  const res = rig.render(2);
  assert.equal(res.rendered, true);
  assert.equal(res.renderOnly, true);
  assert.equal(rig.runtime.scheduler.isPending(), false);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.runtime.scheduler.getStats().scheduled, 2);
});

test('render-only frames pick up paint and texture layer changes without relayout', () => {
  const bindings = { 1: 'atlas-v1', 3: 'logo-v1' };
  const rig = createRig({
    manual: true,
    deps: { textureBindings: bindings },
  });
  rig.init();
  assert.equal(rig.render(1).rendered, true);
  const first = rig.frames[0];
  assert.equal(imageItems(first).length, 1);
  assert.equal(imageItems(first)[0].texOrAtlasPage, 3);
  assert.deepEqual(imageItems(first)[0].uvRect, [0, 0, 1, 1]);
  assert.equal(first.textures, bindings);
  assert.equal(rig.runtime.getDiagnostics().lastFrame.textureUploads, 2);

  rig.resourceMap['logo.png'] = { page: 7, uv: [0.25, 0.25, 0.75, 0.75] };
  bindings[7] = 'logo-v2';
  rig.uploadState.textureUploads = 5;
  rig.uploadState.uploadMs = 0.4;
  rig.runtime.markRenderOnlyDirty('texture-swap');
  const res = rig.render(2);
  assert.equal(res.rendered, true, res.error || 'render-only frame failed');
  assert.equal(res.renderOnly, true);
  assert.equal(rig.log.resolveTree, 1);
  assert.equal(rig.log.resolveDirty.length, 0);
  assert.equal(rig.log.layoutTree, 1);
  assert.equal(rig.log.textLayout, 1);
  assert.equal(rig.log.upload, 2);

  const second = rig.frames[1];
  assert.equal(imageItems(second).length, 1);
  assert.equal(imageItems(second)[0].texOrAtlasPage, 7, 'rebuilt plan reads the updated resource map');
  assert.deepEqual(imageItems(second)[0].uvRect, [0.25, 0.25, 0.75, 0.75]);
  assert.equal(second.textures[7], 'logo-v2', 'draw input carries updated texture bindings');
  assert.ok(second.gradTable, 'rebuilt plan carries a gradient table');
  assert.equal(second.gradTable.version, first.gradTable.version, 'identical stops keep the gradient table version');
  assert.deepEqual(Array.from(second.gradTable.data), Array.from(first.gradTable.data), 'identical stops keep identical gradient table data');
  const snap = rig.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 1);
  assert.equal(snap.lastFrame.textureUploads, 5);
  assert.equal(snap.lastFrame.uploadMs, 0.4);
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.deepEqual(rig.runtime.getLayoutBox(rig.imgNode), { x: 10, y: 50, w: 32, h: 32, contentW: null });
});

test('render-only frame without renderer or composite still updates diagnostics counts', () => {
  const textNode = { nodeType: 3, nodeId: 20, textContent: 'Hi' };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
  textNode.parentNode = root;
  const rows = new Map([
    [root, paintRow({ display: 'block', width: 100, height: 50 }, { bgColor: [0.1, 0.1, 0.2, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 100, height: 50 }],
    [textNode, { x: 2, y: 3, width: 30, height: 16 }],
  ]);
  const tables = createSideTables();
  let resolveTreeCalls = 0;
  let layoutCalls = 0;
  let layoutResult = { nodes: boxes };
  const styleResolver = {
    styleOf: (node) => rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null),
    resolveTree: () => {
      resolveTreeCalls += 1;
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    resolveDirty: () => {
      resolveTreeCalls += 1;
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    getStyleRecordV2: (node, pseudo) => {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || (node.nodeType === 3 ? rows.get(node.parentNode) || null : null);
    },
    getStyleRecordV2SideTables: () => tables,
  };
  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver,
    layoutEngine: {
      layoutTree: () => {
        layoutCalls += 1;
        return layoutResult;
      },
    },
    viewport: { width: 100, height: 50, dpr: 1 },
  });
  runtime.init({ root });
  const first = runtime.renderFrame(1);
  assert.equal(first.rendered, true, first.error || 'frame failed');
  assert.equal(first.instanceCount, 1, 'no renderer: instance count falls back to the packed plan');
  assert.equal(resolveTreeCalls, 1);
  assert.equal(layoutCalls, 1);

  layoutResult = { nodes: new Map([[root, { x: 0, y: 0, width: 100, height: 50 }], [textNode, { x: 2, y: 3, width: 30, height: 16 }]]) };
  runtime.markRenderOnlyDirty();
  const second = runtime.renderFrame(2);
  assert.equal(second.rendered, true, second.error || 'render-only frame failed');
  assert.equal(second.renderOnly, true);
  assert.equal(second.instanceCount, 1);
  assert.equal(resolveTreeCalls, 1, 'style resolution skipped without renderer');
  assert.equal(layoutCalls, 1, 'layout skipped without renderer');
  assert.equal(first.frameMs, null, 'no injected now(): timings stay explicit null');
  const snap = runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 1);
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.equal(snap.lastFrame.drawMs, null, 'no renderer: drawMs stays explicit null');
  assert.equal(snap.drawnBoxes, 1);
  assert.deepEqual(runtime.getLayoutBox(root), { x: 0, y: 0, w: 100, h: 50, contentW: null });
  assert.equal(runtime.layoutBoxes().size, 2);
});
