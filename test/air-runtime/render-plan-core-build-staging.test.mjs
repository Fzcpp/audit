// M758 PERFRPCORE: per-build JS staging contract for the render-plan-core
// adapter (worktree wt-758).
//
// Guards the allocation-free staging cut in `runBuild` / `preparePlanInput`:
//   1. Identical plan / drawPlan output across repeated builds for (a) a
//      transform-only scene that bakes `resolvedTransform` rows into the
//      legacy transform override, (b) a gradient scene with no baked rows,
//      and (c) an empty-side-tables scene.
//   2. Side-table changes still apply immediately on the next build: swapping
//      the tables to an empty container and back flips the gradient plan on
//      the same session handle (no stale UST1 upload, no dropped override).
//   3. The single/pair staging helpers keep the exact wasm staging call
//      sequence of the previous `stageMany([...])` path: one
//      `air_render_input_ensure_capacity` call per staged set, `0` pointers
//      for empty arrays, and pointers laid out in the combined buffer order.
//   4. Style clip-refbox map reads: an empty kernel map shares one read-only
//      lookup and still validates; a live map is copied into a private Map
//      that is not affected by later wasm memory writes.
//
// Pure Node, self-contained: reads the committed dist wasm only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const TRANSFORM_WORD_110 = 110;

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const V5_BINDING = { exports: V5_CORE.exports, memory: V5_CORE.memory };

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

function baseStyleRow() {
  const row = new Uint32Array(128);
  row[0] = 0;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[96] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = 1137180672;
  return row;
}

function emptySideTables() {
  return {
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

function transformRow(matrix) {
  const unset = { unit: 0, value: 0 };
  return {
    matrix: matrix.map((v) => Math.fround(v)),
    originX: unset,
    originY: unset,
    originZ: unset,
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unset,
  };
}

function gradientRow(id, kind, angle, centerX, centerY, stops) {
  return {
    kind,
    angle: { unit: 1, value: angle },
    center: { x: centerX, y: centerY },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: stops.map(([offsetUnit, offsetValue, color]) => ({
      color,
      offset: { unit: offsetUnit, value: offsetValue },
    })),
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

let nextId = 1;
function el(tag, cls, parent) {
  return {
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function snapshotResult(result) {
  return {
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    drawItemCount: result.drawItemCount,
    texturePages: result.plan.texturePages.slice(),
    itemWords: result.itemWords.slice(),
    itemMatrixWords: result.itemMatrixWords.slice(),
    instances: result.instances.slice(),
    batchWords: result.batchWords.slice(),
    drawItems: result.drawItems.slice(),
    packedBuffer: result.packed.buffer.slice(),
    drawPackedBuffer: result.drawPacked.buffer.slice(),
    planItems: result.plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)),
  };
}

// Transform-only scene: two visible elements with transform side rows and a
// layout-published `resolvedTransform`, so `runBuild` appends baked rows to
// the legacy transform override (the lazily allocated `bakedElements` path).
function makeTransformScene() {
  nextId = 1;
  const root = el('div', 'root');
  const a = el('div', 'moved-a', root);
  const b = el('div', 'moved-b', root);
  root.childNodes.push(a, b);

  const sideTables = emptySideTables();
  sideTables.transforms.push(transformRow([1, 0, 0, 1, 0, 0]));
  sideTables.transforms.push(transformRow([2, 0, 0, 2, 1, 1]));
  sideTables.gradients.push(
    gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
      [2, 0, [1, 0, 0, 1]],
      [2, 100, [0, 0, 1, 1]],
    ]),
    gradientRow(2, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
      [2, 0, [0.2, 0.4, 0.6, 1]],
      [2, 100, [0.8, 0.2, 0.4, 1]],
    ]),
  );
  sideTables.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));

  const rootRow = baseStyleRow();
  const aRow = baseStyleRow();
  aRow[TRANSFORM_WORD_110] = 1;
  aRow[114] = 1;
  const bRow = baseStyleRow();
  bRow[TRANSFORM_WORD_110] = 2;
  bRow[114] = 2;
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 10, y: 10, width: 100, height: 60, resolvedTransform: [1, 0, 0, 1, 5, 0] }],
    [b, { x: 120, y: 10, width: 100, height: 60, resolvedTransform: [1, 0, 0, 1, -4, 3] }],
  ]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
    styleRecordV2SideTables: sideTables,
  };
  return { root, a, b, sideTables, rows, boxes, input };
}

// Gradient scene with no baked transform rows (the common `bakedElements`
// fast path).
function makeGradientScene(sideTablesOverride) {
  nextId = 1;
  const root = el('div', 'root');
  const a = el('div', 'grad-a', root);
  const b = el('div', 'grad-b', root);
  root.childNodes.push(a, b);

  const sideTables = sideTablesOverride || emptySideTables();
  if (!sideTablesOverride) {
    sideTables.gradients.push(
      gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
        [2, 0, [1, 0, 0, 1]],
        [2, 100, [0, 0, 1, 1]],
      ]),
      gradientRow(2, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
        [2, 0, [0.2, 0.4, 0.6, 1]],
        [2, 100, [0.8, 0.2, 0.4, 1]],
      ]),
    );
    sideTables.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));
  }

  const rootRow = baseStyleRow();
  const aRow = baseStyleRow();
  aRow[114] = 1;
  const bRow = baseStyleRow();
  bRow[114] = 2;
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 10, y: 10, width: 100, height: 60 }],
    [b, { x: 120, y: 10, width: 100, height: 60 }],
  ]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
    styleRecordV2SideTables: sideTables,
  };
  return { root, a, b, sideTables, rows, boxes, input };
}

test('M758: transform-baked scene returns identical plan/drawPlan across repeated builds', () => {
  const scene = makeTransformScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const first = adapter.buildPlan(scene.input);
    assert.equal(first.ok, true);
    assert.ok(first.instanceCount > 0, 'transform scene produces instances');
    assert.ok(Array.isArray(first.plan.items) && first.plan.items.length > 0, 'plan items populated');
    const expected = snapshotResult(first);

    const second = adapter.buildPlan(scene.input);
    assert.deepEqual(snapshotResult(second), expected, 'repeat build deep-equal');
    const third = adapter.buildPlan(scene.input);
    assert.deepEqual(snapshotResult(third), expected, 'third build deep-equal');
    assert.notEqual(second.plan.items, first.plan.items, 'plan items are distinct arrays');
    assert.notEqual(second.instances, first.instances, 'instance streams are distinct');
  } finally {
    adapter.dispose();
  }
});

test('M758: gradient scene (no baked rows) returns identical plan/drawPlan across repeated builds', () => {
  const scene = makeGradientScene();
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const first = adapter.buildPlan(scene.input);
    assert.equal(first.ok, true);
    assert.ok(first.plan.texturePages.length >= 1, 'gradient texture page present');
    const expected = snapshotResult(first);

    const second = adapter.buildPlan(scene.input);
    assert.deepEqual(snapshotResult(second), expected, 'repeat build deep-equal');
    const freshContainer = { ...scene.sideTables };
    const third = adapter.buildPlan({ ...scene.input, styleRecordV2SideTables: freshContainer });
    assert.deepEqual(snapshotResult(third), expected, 'fresh-container build deep-equal');
  } finally {
    adapter.dispose();
  }
});

test('M758: side-table content changes apply immediately on the same session (and revert cleanly)', () => {
  const sceneA = makeGradientScene();
  const tablesB = emptySideTables();
  tablesB.gradients.push(
    gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
      [2, 0, [0, 1, 0, 1]],
      [2, 100, [1, 1, 0, 1]],
    ]),
    gradientRow(2, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
      [2, 0, [0.1, 0.9, 0.2, 1]],
      [2, 100, [0.9, 0.1, 0.8, 1]],
    ]),
  );
  tablesB.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));
  const sceneB = makeGradientScene(tablesB);
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const firstA = adapter.buildPlan(sceneA.input);
    assert.equal(firstA.ok, true);
    assert.ok(firstA.plan.texturePages.length >= 1, 'scene A has gradient texture pages');
    const snapA = snapshotResult(firstA);

    // Swap the side tables to different content on the same session handle: the
    // next build consumes the new UST1 upload immediately.
    const firstB = adapter.buildPlan(sceneB.input);
    assert.equal(firstB.ok, true);
    const snapB = snapshotResult(firstB);
    assert.notDeepEqual(snapB, snapA, 'changed side tables change the plan');

    // Re-upload the original tables and back: each switch is applied at once.
    assert.deepEqual(snapshotResult(adapter.buildPlan(sceneA.input)), snapA, 'A restored after B');
    assert.deepEqual(snapshotResult(adapter.buildPlan(sceneB.input)), snapB, 'B restored after A');
  } finally {
    adapter.dispose();
  }
});

test('M758: staging helpers keep the wasm staging call sequence, pointers and lengths', () => {
  const scene = makeTransformScene();
  const calls = [];
  const wrapped = { ...V5_CORE.exports };
  const ensure = V5_CORE.exports.air_render_input_ensure_capacity;
  const setTree = V5_CORE.exports.air_render_set_tree;
  const setStyles = V5_CORE.exports.air_render_set_styles;
  const setText = V5_CORE.exports.air_render_set_text;
  const setSideTables = V5_CORE.exports.air_render_set_side_tables;
  const setTransforms = V5_CORE.exports.air_render_set_transforms;
  const setResources = V5_CORE.exports.air_render_set_resources;
  const setBlend = V5_CORE.exports.air_render_set_blend;
  const setClipRefbox = V5_CORE.exports.air_render_set_clip_refbox;

  wrapped.air_render_input_ensure_capacity = (bytes) => {
    const ptr = ensure(bytes);
    calls.push({ op: 'ensure', bytes, ptr: ptr >>> 0 });
    return ptr;
  };
  wrapped.air_render_set_tree = (h, np, nl, cp, cl) => {
    calls.push({ op: 'tree', nodesPtr: np >>> 0, nodesLen: nl, childrenPtr: cp >>> 0, childrenLen: cl });
    return setTree(h, np, nl, cp, cl);
  };
  wrapped.air_render_set_styles = (h, p, l) => {
    calls.push({ op: 'styles', ptr: p >>> 0, len: l });
    return setStyles(h, p, l);
  };
  wrapped.air_render_set_text = (h, rp, rl, gp, gl) => {
    calls.push({ op: 'text', runsPtr: rp >>> 0, runsLen: rl, glyphsPtr: gp >>> 0, glyphsLen: gl });
    return setText(h, rp, rl, gp, gl);
  };
  wrapped.air_render_set_side_tables = (h, p, l) => {
    calls.push({ op: 'sideTables', ptr: p >>> 0, len: l });
    return setSideTables(h, p, l);
  };
  wrapped.air_render_set_transforms = (h, p, l) => {
    calls.push({ op: 'transforms', ptr: p >>> 0, len: l });
    return setTransforms(h, p, l);
  };
  wrapped.air_render_set_resources = (h, p, rows) => {
    calls.push({ op: 'resources', ptr: p >>> 0, rows });
    return setResources(h, p, rows);
  };
  wrapped.air_render_set_blend = (h, p, rows) => {
    calls.push({ op: 'blend', ptr: p >>> 0, rows });
    return setBlend(h, p, rows);
  };
  wrapped.air_render_set_clip_refbox = (h, p, rows) => {
    calls.push({ op: 'clipRefbox', ptr: p >>> 0, rows });
    return setClipRefbox(h, p, rows);
  };

  const reference = createRenderPlanCoreAdapter(V5_BINDING);
  const spy = createRenderPlanCoreAdapter({ exports: wrapped, memory: V5_CORE.memory });
  try {
    const expected = reference.buildPlan(scene.input);
    calls.length = 0;
    const actual = spy.buildPlan(scene.input);
    assert.deepEqual(snapshotResult(actual), snapshotResult(expected), 'hooked adapter output matches');

    const byOp = (op) => calls.filter((c) => c.op === op);
    const ensures = byOp('ensure');
    // Non-empty staged sets in runBuild order: tree pair, styles, side tables,
    // baked transforms. Empty sets (text pair, resources, blend, clip refbox)
    // stage pointer 0 without an ensure_capacity call, as `stageMany` did.
    assert.equal(ensures.length, 4, 'one ensure_capacity per non-empty staged set');

    const tree = byOp('tree')[0];
    assert.ok(tree.nodesLen > 0 && tree.childrenLen > 0, 'node/children staged');
    assert.notEqual(tree.nodesPtr, 0, 'node pointer non-zero');
    assert.equal(tree.childrenPtr, tree.nodesPtr + tree.nodesLen * 4, 'children follow nodes in the combined staging buffer');
    assert.equal(ensures[0].bytes, (tree.nodesLen + tree.childrenLen) * 4, 'tree pair staged with one combined call');

    const styles = byOp('styles')[0];
    assert.ok(styles.len > 0 && styles.ptr !== 0, 'styles staged');
    assert.equal(ensures[1].bytes, styles.len * 4, 'styles staged alone');

    const text = byOp('text')[0];
    assert.equal(text.runsLen, 0, 'transform scene stages no runs');
    assert.equal(text.glyphsLen, 0, 'transform scene stages no glyphs');
    assert.equal(text.runsPtr, 0, 'empty run array yields pointer 0');
    assert.equal(text.glyphsPtr, 0, 'empty glyph array yields pointer 0');

    const side = byOp('sideTables')[0];
    assert.ok(side.len > 0 && side.ptr !== 0, 'UST1 stream staged');
    assert.equal(ensures[2].bytes, side.len * 4, 'UST1 staged alone');

    const trans = byOp('transforms')[0];
    assert.ok(trans.len > 0 && trans.ptr !== 0, 'baked transform override staged (20-word rows)');
    assert.equal(trans.len % 20, 0, 'transform override row stride');
    assert.equal(trans.len, 4 * 20, 'two base rows plus two baked rows');
    assert.equal(ensures[3].bytes, trans.len * 4, 'transforms staged alone');

    assert.equal(byOp('resources')[0].rows, 0, 'no resources -> row_count 0 clearing call still issued');
    assert.equal(byOp('resources')[0].ptr, 0, 'empty resources -> pointer 0');
    assert.equal(byOp('blend')[0].rows, 0, 'no blend rows -> clearing call still issued');
    assert.equal(byOp('blend')[0].ptr, 0, 'empty blend -> pointer 0');
    assert.equal(byOp('clipRefbox')[0].rows, 0, 'no clip refbox rows -> clearing call still issued');
    assert.equal(byOp('clipRefbox')[0].ptr, 0, 'empty clip refbox -> pointer 0');
  } finally {
    spy.dispose();
    reference.dispose();
  }
});

test('M758: style clip-refbox map reads validate empty maps and fail closed on malformed maps', () => {
  const base = makeGradientScene();
  const build = (core) => {
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      return adapter.buildPlan(base.input);
    } finally {
      adapter.dispose();
    }
  };

  // Empty kernel map: len 0 / ptr 0 is accepted and builds the reference plan.
  {
    const exportsObj = { ...V5_CORE.exports };
    exportsObj.air_style_clip_refbox_map_len = () => 0;
    exportsObj.air_style_clip_refbox_map_ptr = () => 0;
    const result = build({ exports: exportsObj, memory: V5_CORE.memory });
    assert.deepEqual(snapshotResult(result), snapshotResult(build(V5_BINDING)), 'empty map build matches the real core');
  }

  // Empty map still fails closed on a non-zero pointer.
  for (const [label, lenValue, ptrValue] of [
    ['odd length', 3, 1024],
    ['null pointer with length', 2, 0],
    ['empty length with non-zero pointer', 0, 1024],
  ]) {
    const exportsObj = { ...V5_CORE.exports };
    exportsObj.air_style_clip_refbox_map_len = () => lenValue;
    exportsObj.air_style_clip_refbox_map_ptr = () => ptrValue;
    assert.throws(
      () => build({ exports: exportsObj, memory: V5_CORE.memory }),
      (err) => {
        assert.ok(err instanceof RenderPlanCoreError, `${label}: typed error class`);
        assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID, `${label}: typed error code`);
        return true;
      },
      `${label}: malformed map fails closed`,
    );
  }
});
