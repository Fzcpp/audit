// M922: pseudo placeholder zero-area clip culling aligned with Rust
// `rect_intersects_clip` (M917 strict zero-area clip culling).
//
// `pseudoPlaceholderCulledByClip` governs the placeholder reattachment meta
// queue in `stagePseudo`: a culled descriptor queues no meta, so duplicate
// same-origin + pseudo + opacity + content-box descriptors keep a FIFO that
// matches the kernel's emitted placeholder items. Before the fix a clipRect
// collapsed on ONE axis (w <= 0 xor h <= 0) was treated as non-culling in JS
// while the kernel already culled it, so a stale meta entry shifted the
// reattached `text` of the next visible placeholder.
//
// Observable contract driven through the public kernel path
// (`createRenderPlanCoreAdapter(...).buildPlan`):
//   - clipRect w=0,h>0 / w>0,h=0 / both axes <=0 (incl. negative single axis)
//     culls the zero-area-clipped placeholder: a following unclipped
//     duplicate keeps its own reattached text;
//   - a positive-area clipRect intersecting the content box keeps the
//     placeholder visible with its text, fontSize and box mirror;
//   - a positive-area clipRect disjoint from the content box still culls
//     under the original AABB logic;
//   - no clip (absent / null) never culls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });
const BOX = Object.freeze({ x: 12, y: 22, width: 20, height: 10 });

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
function el(tag, cls, parent) {
  const node = {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function buildFixture() {
  nextNodeId = 1;
  const root = el('div', 'root', null);
  const card = el('div', 'card', root);
  const resolver = createKernelTestHarness({
    rules: [
      { selector: '.root', declarations: { 'background-color': 'rgb(10, 10, 10)' } },
      { selector: '.card', declarations: { 'background-color': 'rgb(51, 68, 85)', width: '120px', height: '60px' } },
      {
        selector: '.card::before',
        declarations: {
          content: '""', display: 'block', width: '20px', height: '10px', 'background-color': 'rgb(255, 0, 0)',
        },
      },
      {
        selector: '.card::after',
        declarations: {
          content: '""', display: 'block', width: '20px', height: '10px', 'background-color': 'rgb(0, 0, 255)',
        },
      },
    ],
    core: V5_CORE,
  });
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, { x: 0, y: 0, width: 120, height: 60 }],
  ]);
  const baseInput = {
    root,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => resolver.getComputedBox(node),
    viewport: VP,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo === undefined ? null : pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
  };
  return {
    root,
    card,
    resolver,
    baseInput,
    beforeRow: resolver.getStyleRecordV2(card, '::before'),
    afterRow: resolver.getStyleRecordV2(card, '::after'),
  };
}

function descriptor(fixture, { pseudo = '::before', content, order, clipRect, layoutBox = BOX }) {
  const d = {
    originNode: fixture.card,
    pseudo,
    style: pseudo === '::after' ? fixture.afterRow : fixture.beforeRow,
    layoutBox,
    content,
    order,
  };
  if (clipRect !== undefined) d.clipRect = clipRect;
  return d;
}

function buildPlaceholders(fixture, pseudoElements) {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const out = adapter.buildPlan({ ...fixture.baseInput, pseudoElements });
    return {
      items: out.items.filter((item) => item.role === 'pseudo-content'),
      boxes: out.plan.boxes.filter((entry) => entry.role === 'pseudo-content'),
    };
  } finally {
    adapter.dispose();
  }
}

function assertSingleVisiblePlaceholder(result, text, pseudo) {
  assert.equal(result.items.length, 1, 'exactly one visible pseudo-content placeholder');
  assert.equal(result.items[0].placeholder, true, 'placeholder marker set');
  assert.equal(result.items[0].pseudo, pseudo, 'placeholder pseudo name');
  assert.equal(result.items[0].text, text, 'reattached placeholder text');
  assert.equal(result.boxes.length, 1, 'one pseudo-content box mirror');
  assert.equal(result.boxes[0].text, text, 'box mirror text');
}

test('M922 pseudo placeholder: clipRect w=0,h>0 culls meta and keeps the next duplicate aligned', () => {
  const fixture = buildFixture();
  const result = buildPlaceholders(fixture, [
    descriptor(fixture, {
      content: '"zero-width"', order: 0, clipRect: { x: 12, y: 22, width: 0, height: 10 },
    }),
    descriptor(fixture, { content: '"real"', order: 1 }),
  ]);
  assertSingleVisiblePlaceholder(result, 'real', '::before');
  assert.deepEqual(result.items[0].rect, [12, 22, 20, 10], 'visible placeholder content rect');
});

test('M922 pseudo placeholder: clipRect w>0,h=0 culls meta and keeps the next duplicate aligned', () => {
  const fixture = buildFixture();
  const result = buildPlaceholders(fixture, [
    descriptor(fixture, {
      content: '"zero-height"', order: 0, clipRect: { x: 12, y: 22, width: 20, height: 0 },
    }),
    descriptor(fixture, { content: '"real-h"', order: 1 }),
  ]);
  assertSingleVisiblePlaceholder(result, 'real-h', '::before');
});

test('M922 pseudo placeholder: clipRect collapsed on both axes (or negative on one axis) culls meta', () => {
  const fixture = buildFixture();
  const cases = [
    { label: 'both zero', clipRect: { x: 12, y: 22, width: 0, height: 0 }, text: 'real-both' },
    { label: 'negative width', clipRect: { x: 12, y: 22, width: -4, height: 10 }, text: 'real-neg-w' },
    { label: 'negative height', clipRect: { x: 12, y: 22, width: 20, height: -3 }, text: 'real-neg-h' },
    { label: 'both negative', clipRect: { x: 12, y: 22, width: -1, height: -1 }, text: 'real-neg-both' },
  ];
  for (const { label, clipRect, text } of cases) {
    const result = buildPlaceholders(fixture, [
      descriptor(fixture, { content: '"culled"', order: 0, clipRect }),
      descriptor(fixture, { content: JSON.stringify(text), order: 1 }),
    ]);
    assertSingleVisiblePlaceholder(result, text, '::before');
    assert.ok(true, label);
  }
  // A lone zero-area-clipped placeholder emits nothing at all.
  const lone = buildPlaceholders(fixture, [
    descriptor(fixture, { content: '"solo"', order: 0, clipRect: { x: 12, y: 22, width: 0, height: 10 } }),
  ]);
  assert.equal(lone.items.length, 0, 'zero-area-clipped placeholder emits no item');
  assert.equal(lone.boxes.length, 0, 'zero-area-clipped placeholder emits no box mirror');
});

test('M922 pseudo placeholder: positive-area clipRect intersecting the content box stays visible', () => {
  const fixture = buildFixture();
  const result = buildPlaceholders(fixture, [
    descriptor(fixture, {
      content: '"visible"', order: 0, clipRect: { x: 12, y: 22, width: 10, height: 5 },
    }),
  ]);
  assertSingleVisiblePlaceholder(result, 'visible', '::before');
  assert.equal(typeof result.items[0].fontSize, 'number', 'placeholder keeps fontSize meta');

  const partial = buildPlaceholders(fixture, [
    descriptor(fixture, {
      content: '"partial"', order: 0, clipRect: { x: 0, y: 0, width: 32, height: 26 },
    }),
  ]);
  assertSingleVisiblePlaceholder(partial, 'partial', '::before');
});

test('M922 pseudo placeholder: positive-area clipRect disjoint from the content box still culls', () => {
  const fixture = buildFixture();
  const result = buildPlaceholders(fixture, [
    descriptor(fixture, {
      content: '"far"', order: 0, clipRect: { x: 200, y: 150, width: 10, height: 10 },
    }),
    descriptor(fixture, { content: '"real-e"', order: 1 }),
  ]);
  assertSingleVisiblePlaceholder(result, 'real-e', '::before');
  const lone = buildPlaceholders(fixture, [
    descriptor(fixture, { content: '"far"', order: 0, clipRect: { x: 200, y: 150, width: 10, height: 10 } }),
  ]);
  assert.equal(lone.items.length, 0, 'disjoint positive clip culls the placeholder item');
});

test('M922 pseudo placeholder: no clip (absent / null) is never culled', () => {
  const fixture = buildFixture();
  const result = buildPlaceholders(fixture, [
    descriptor(fixture, { pseudo: '::before', content: '"plain"', order: 0 }),
    descriptor(fixture, {
      pseudo: '::after', content: '"nulled"', order: 1, clipRect: null,
      layoutBox: { x: 60, y: 5, width: 20, height: 10 },
    }),
  ]);
  assert.equal(result.items.length, 2, 'both unclipped placeholders emitted');
  const byPseudo = new Map(result.items.map((item) => [item.pseudo, item]));
  assert.equal(byPseudo.get('::before').text, 'plain', 'absent clipRect reattaches text');
  assert.equal(byPseudo.get('::after').text, 'nulled', 'null clipRect reattaches text');
  assert.deepEqual(byPseudo.get('::before').rect, [12, 22, 20, 10], '::before rect');
  assert.deepEqual(byPseudo.get('::after').rect, [60, 5, 20, 10], '::after rect');
});
