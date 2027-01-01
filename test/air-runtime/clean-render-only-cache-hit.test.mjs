// M757 regression: clean render-only frames must reuse the cached plan when side tables
// exceed the M1400 fingerprint width limit, but ONLY when content equality is provable
// (deeply frozen data graph with identical reference, or matching content signature).
// Pure Node; self-contained fixture adapted from runtime-renderonly-plan-invalidation.test.mjs.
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
  let tables = createSideTables();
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
    getTables: () => tables,
    setTables: (next) => { tables = next; },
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


function freezeDataGraph(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) freezeDataGraph(value[key], seen);
  return Object.freeze(value);
}

function makeWideTables() {
  const tables = createSideTables();
  for (let i = 0; i < 300; i += 1) {
    tables.backdropFilters.push({
      steps: [{
        kind: SIDE_V2_FILTER_KIND.blur,
        value: 6 + i,
        resourceId: 0,
        shadowRef: 0,
        offsetX: 0,
        offsetY: 0,
        blur: 0,
        color: [0, 0, 0, 0],
      }],
    });
  }
  return tables;
}

test('M757 deeply frozen wide side tables with identical reference hit clean plan reuse', () => {
  const rig = createHudRig();
  rig.setTables(freezeDataGraph(makeWideTables()));
  rig.init();
  const first = rig.render(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  const s1 = rig.runtime.getStats();
  assert.equal(s1.planBuilds, 1);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const second = rig.render(32);
  const s2 = rig.runtime.getStats();
  assert.equal(second.rendered, true, second.error || 'second frame failed');
  assert.equal(second.renderOnly, true, 'expected renderOnly frame: ' + JSON.stringify({ s1, s2 }));
  assert.equal(s2.planBuilds, s1.planBuilds, 'planBuilds must not grow on clean renderOnly reuse: ' + JSON.stringify({ s1, s2 }));
  assert.equal(s2.planReuses, s1.planReuses + 1, 'planReuses must increment: ' + JSON.stringify({ s1, s2 }));
});

test('M757 non-frozen wide side tables never reuse cached plan (mutated in place rebuilds)', () => {
  const rig = createHudRig();
  const wide = makeWideTables();
  rig.setTables(wide);
  rig.init();
  rig.render(16);
  const s1 = rig.runtime.getStats();
  assert.equal(s1.planBuilds, 1);

  wide.backdropFilters[0].steps[0].value = 14;
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  rig.render(32);
  const s2 = rig.runtime.getStats();
  assert.equal(s2.planReuses, s1.planReuses, 'non-frozen wide tables must not hit reference fast path: ' + JSON.stringify({ s1, s2 }));
  assert.ok(s2.planBuilds > s1.planBuilds, 'mutated wide tables must trigger rebuild: ' + JSON.stringify({ s1, s2 }));
});

test('M757 small mutable side tables keep signature gate (in-place mutation rebuilds, clean frame reuses)', () => {
  const rig = createHudRig();
  rig.init();
  rig.render(16);
  const s1 = rig.runtime.getStats();
  assert.equal(s1.planBuilds, 1);

  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  const cleanSecond = rig.render(32);
  assert.equal(cleanSecond.renderOnly, true);
  const s2 = rig.runtime.getStats();
  assert.equal(s2.planReuses, s1.planReuses + 1, 'clean small tables must still reuse via signature');

  const tables = rig.getTables();
  tables.backdropFilters[0].steps[0].value = 18;
  rig.runtime.markRenderOnlyDirty('webgl2-3d-overlay');
  rig.render(48);
  const s3 = rig.runtime.getStats();
  assert.equal(s3.planReuses, s2.planReuses, 'in-place signature change must invalidate reuse');
  assert.ok(s3.planBuilds > s2.planBuilds, 'in-place signature change must rebuild plan');
});
