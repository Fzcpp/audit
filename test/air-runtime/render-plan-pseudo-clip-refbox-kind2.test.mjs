// M268 (A): pseudo-element (kernel node kind 2) clip-path reference-box staging.
//
// `clipRefboxKindForRecord` used to return CLIP_REFBOX_KIND.NONE whenever
// `rec.kind !== 0`, so pseudo rows (kind 2) never staged an
// `air_render_set_clip_refbox` row and the render kernel resolved their clip
// shape against the UST1 placeholder viewport refBox instead of the pseudo
// border box. These pins drive the real style-kernel resolver + committed
// audit core through `preparePlanInput` and the kernel build:
//   - a clipped 100x30 pseudo stages a refbox row from its own border box, so
//     the kernel clip polygon is [50,0],[100,15],[50,30],[0,15] (not the
//     300x200 viewport shape);
//   - pseudo geometry-box keywords (padding-box / content-box) resolve against
//     the pseudo border box with the pseudo's own border/padding insets;
//   - pseudo rows without a staged clip (word 111 == 0) and rows with an
//     unusable box keep kind 0 (fail closed, no refbox row staged);
//   - element rows (kind 0) keep their existing refbox staging;
//   - non-element/non-pseudo kinds (text rows, kind 1) never stage refbox rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  CLIP_REFBOX_KIND,
  CLIP_REFBOX_STRIDE_U32,
  createRenderPlanCoreAdapter,
  preparePlanInput,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });
const CLIP_PATH_FLAG = 128;
const PSEUDO_BOX = Object.freeze({ x: 0, y: 0, width: 100, height: 30 });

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
const valueCoreAdapter = createValueCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

let nextNodeId = 1;
function resetIds() {
  nextNodeId = 1;
}
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

// The pseudo rule set drives a real kernel pseudo row for `.card::before`
// (word 111 clipShapes ref set by the kernel) plus an unclipped `.card::after`
// control row. The pseudo is laid out as the 100x30 border box the kernel
// clip row must be resolved against.
function buildPseudoClipFixture(pseudoDeclarations) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = createKernelTestHarness({
    rules: [
      { selector: '.card', declarations: { 'background-color': 'rgb(51, 68, 85)', width: '120px', height: '60px' } },
      {
        selector: '.card::before',
        declarations: {
          content: '""',
          display: 'block',
          width: '100px',
          height: '30px',
          'background-color': 'rgb(255, 0, 0)',
          ...pseudoDeclarations,
        },
      },
      {
        selector: '.card::after',
        declarations: { content: '""', display: 'block', width: '20px', height: '10px', 'background-color': 'rgb(0, 0, 255)' },
      },
    ],
    core: V5_CORE,
  });
  const res = resolver.resolveTree(root, { viewport: VP });
  const beforeRow = resolver.getStyleRecordV2(card, '::before');
  const afterRow = resolver.getStyleRecordV2(card, '::after');
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, { x: 0, y: 0, width: 120, height: 60 }],
  ]);
  const pseudoElements = [
    { originNode: card, pseudo: '::before', style: beforeRow, layoutBox: PSEUDO_BOX, content: '""', order: 0 },
    { originNode: card, pseudo: '::after', style: afterRow, layoutBox: { x: 0, y: 0, width: 20, height: 10 }, content: '""', order: 1 },
  ];
  const input = {
    root,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => resolver.getComputedBox(node),
    viewport: VP,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined ? null : pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    pseudoElements,
  };
  return { root, card, resolver, res, input, beforeRow, afterRow };
}

function clipTableRow(table, slot) {
  assert.ok(table, 'kernel clip table must be present');
  assert.ok(slot >= 0 && slot < table.height, `clip slot ${slot} out of range (height ${table.height})`);
  const base = slot * table.width * 4;
  const kind = Math.round(table.data[base]);
  if (kind === 1) {
    const count = Math.round(table.data[base + 2]);
    return {
      kind,
      type: 'polygon',
      points: Array.from({ length: count }, (_, i) => ({
        x: table.data[base + (1 + i * 2) * 4],
        y: table.data[base + (1 + i * 2) * 4 + 1],
      })),
    };
  }
  if (kind === 2) {
    return {
      kind,
      type: 'inset',
      rect: {
        x: table.data[base + 4],
        y: table.data[base + 5],
        w: table.data[base + 6],
        h: table.data[base + 7],
      },
    };
  }
  return { kind };
}

function closeTo(actual, expected, label, eps = 1e-3) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected}`);
}

// Decode the staged `air_render_set_clip_refbox` table row for a record index.
function refboxRow(words, index) {
  assert.ok(words, 'clipRefboxWords staged');
  const base = index * CLIP_REFBOX_STRIDE_U32;
  const f32 = (bits) => new Float32Array(new Uint32Array([bits >>> 0]).buffer)[0];
  return {
    kind: words[base] >>> 0,
    box: {
      x: f32(words[base + 1]),
      y: f32(words[base + 2]),
      w: f32(words[base + 3]),
      h: f32(words[base + 4]),
    },
    border: [f32(words[base + 5]), f32(words[base + 6]), f32(words[base + 7]), f32(words[base + 8])],
    padding: [f32(words[base + 9]), f32(words[base + 10]), f32(words[base + 11]), f32(words[base + 12])],
  };
}

// Locate the staged pseudo node record index in the prepared plan input.
function pseudoIndex(prepared, pseudo) {
  const words = prepared.nodeWords;
  const stride = 12;
  for (let i = 0; i < prepared.stats.nodes; i += 1) {
    const base = i * stride;
    const kind = words[base + 6] >>> 0;
    const flags = words[base + 7] >>> 0;
    if (kind !== 2) continue;
    const pseudoCode = (flags >> 1) & 0b11;
    if ((pseudo === '::before' && pseudoCode === 1) || (pseudo === '::after' && pseudoCode === 2)) return i;
  }
  return -1;
}

test('M268 pseudo clip refbox: kind 2 pseudo records stage a refbox row from their own border box', () => {
  const fixture = buildPseudoClipFixture({ 'clip-path': 'polygon(50% 0, 100% 50%, 50% 100%, 0 50%)' });
  assert.notEqual(fixture.beforeRow[111] >>> 0, 0, 'pseudo clip row carries clipShapes word 111');
  const prepared = preparePlanInput(fixture.input, {
    coreAbiVersion: 5,
    clipRefboxAvailable: true,
  });
  assert.ok(prepared.clipRefboxWords, 'clip refbox words staged for the pseudo');
  assert.ok(prepared.stats.pseudoNodes >= 2, 'pseudo nodes staged');

  const beforeIdx = pseudoIndex(prepared, '::before');
  assert.ok(beforeIdx >= 0, '::before pseudo row located');
  const row = refboxRow(prepared.clipRefboxWords, beforeIdx);
  assert.equal(row.kind, CLIP_REFBOX_KIND.BORDER_BOX, 'pseudo refbox kind is border-box');
  assert.deepEqual(row.box, { x: 0, y: 0, w: 100, h: 30 }, 'pseudo refbox box is the 100x30 pseudo border box');

  // The unclipped ::after pseudo row keeps kind 0 (no staged clip, no row).
  const afterIdx = pseudoIndex(prepared, '::after');
  assert.ok(afterIdx >= 0, '::after pseudo row located');
  assert.equal(refboxRow(prepared.clipRefboxWords, afterIdx).kind, CLIP_REFBOX_KIND.NONE, 'unclipped pseudo stays kind 0');
});

test('M268 pseudo clip refbox: kernel resolves the pseudo clip polygon against the 100x30 pseudo box', () => {
  const fixture = buildPseudoClipFixture({ 'clip-path': 'polygon(50% 0, 100% 50%, 50% 100%, 0 50%)' });
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const out = adapter.buildPlan(fixture.input);
    const pseudoItem = out.items.find((entry) => entry.pseudo === '::before');
    assert.ok(pseudoItem, 'pseudo item emitted');
    assert.equal(pseudoItem.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'pseudo item carries the clip-path flag');
    assert.deepEqual(pseudoItem.rect, [0, 0, 100, 30], 'pseudo item rect is the 100x30 pseudo border box');
    const row = clipTableRow(out.clipTable, Math.round(pseudoItem.auxHandle));
    assert.equal(row.type, 'polygon', 'pseudo clip row is the polygon shape');
    const points = row.points.map((p) => ({ x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 }));
    assert.deepEqual(points, [
      { x: 50, y: 0 },
      { x: 100, y: 15 },
      { x: 50, y: 30 },
      { x: 0, y: 15 },
    ], 'pseudo clip polygon resolves against the 100x30 pseudo box, not the viewport');
    assert.equal(out.stats.clipRefboxStaged, 1, 'pseudo refbox row staged (the only clipped row)');
    assert.equal(out.stats.clipRefboxRows, out.stats.nodes, 'refbox rows align with node rows');
  } finally {
    adapter.dispose();
  }
});

test('M268 pseudo clip refbox: pseudo geometry-box keywords resolve against the pseudo border box with pseudo insets', () => {
  const fixture = buildPseudoClipFixture({
    'clip-path': 'padding-box inset(0)',
    padding: '5px',
    border: '2px solid rgb(0, 0, 0)',
  });
  const prepared = preparePlanInput(fixture.input, {
    coreAbiVersion: 5,
    clipRefboxAvailable: true,
  });
  assert.ok(prepared.clipRefboxWords, 'clip refbox words staged');
  const beforeIdx = pseudoIndex(prepared, '::before');
  assert.ok(beforeIdx >= 0, '::before pseudo row located');
  const row = refboxRow(prepared.clipRefboxWords, beforeIdx);
  assert.equal(row.kind, CLIP_REFBOX_KIND.BORDER_BOX, 'no style-refbox map bound: default border-box kind');
  assert.deepEqual(row.box, { x: 0, y: 0, w: 100, h: 30 }, 'pseudo refbox box stays the pseudo border box');
  assert.deepEqual(row.border, [2, 2, 2, 2], 'pseudo border insets staged');
  assert.deepEqual(row.padding, [5, 5, 5, 5], 'pseudo padding insets staged');

  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const out = adapter.buildPlan(fixture.input);
    const pseudoItem = out.items.find((entry) => entry.pseudo === '::before');
    assert.ok(pseudoItem, 'pseudo item emitted');
    const shape = clipTableRow(out.clipTable, Math.round(pseudoItem.auxHandle));
    assert.equal(shape.type, 'inset', 'padding-box inset(0) resolves to an inset shape');
    closeTo(shape.rect.x, 2, 'padding-box inset x (border inset)');
    closeTo(shape.rect.y, 2, 'padding-box inset y (border inset)');
    closeTo(shape.rect.w, 96, 'padding-box inset w (100 - 2*2)');
    closeTo(shape.rect.h, 26, 'padding-box inset h (30 - 2*2)');
  } finally {
    adapter.dispose();
  }
});

test('M268 pseudo clip refbox: unsupported/missing pseudo clip sources stay fail-closed (kind 0, no refbox row)', () => {
  const fixture = buildPseudoClipFixture({ 'clip-path': 'polygon(50% 0, 100% 50%, 50% 100%, 0 50%)' });
  // Hostile clone of the pseudo record: drop the staged clip word 111 and the
  // pseudo layout box so neither the clip nor the border box exists.
  const prepared = preparePlanInput(fixture.input, {
    coreAbiVersion: 5,
    clipRefboxAvailable: true,
  });
  const beforeIdx = pseudoIndex(prepared, '::before');
  assert.ok(beforeIdx >= 0, '::before pseudo row located');
  const kindBefore = refboxRow(prepared.clipRefboxWords, beforeIdx).kind;
  assert.equal(kindBefore, CLIP_REFBOX_KIND.BORDER_BOX, 'baseline pseudo stages border-box');

  // No clip on any node: no refbox table at all (fail closed, nothing staged).
  resetIds();
  const root = el('div', 'root');
  const plain = el('div', 'plain');
  root.childNodes.push(plain);
  plain.parentNode = root;
  const resolver = createKernelTestHarness({
    rules: [
      { selector: '.plain', declarations: { 'background-color': 'rgb(9, 9, 9)', width: '50px', height: '20px' } },
    ],
    core: V5_CORE,
  });
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [plain, { x: 0, y: 0, width: 50, height: 20 }],
  ]);
  const unclipped = preparePlanInput({
    root,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => resolver.getComputedBox(node),
    viewport: VP,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined ? null : pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
  }, {
    coreAbiVersion: 5,
    clipRefboxAvailable: true,
  });
  assert.equal(unclipped.clipRefboxWords, null, 'no clipped rows -> no clip refbox table');
  assert.equal(unclipped.stats.clipRefboxStaged, undefined, 'no refbox rows staged');
});
