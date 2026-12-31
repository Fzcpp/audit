import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/index.mjs';
import { RENDER_KIND, INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/index.mjs';
import {
  createStyleRecord,
  BORDER_STYLE,
  STYLE_U32,
  writeStyleF32,
  writeStyleI32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  INSTANCE_FLAGS,
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
  preparePseudoElements,
  normalizePseudoElementName,
} from './oracle/render-plan-oracle.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) close(actual[i], expected[i], eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
}

let nextId = 1;

function el(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? nextId++ : opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  for (const child of opts.children || []) append(node, child);
  return node;
}

function append(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function textNode(text, nodeId) {
  return {
    nodeId: nodeId === undefined ? nextId++ : nodeId,
    tagName: '#TEXT',
    nodeType: 3,
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function doc(children) {
  const root = {
    nodeId: nextId++,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) append(root, child);
  return root;
}

const DEFAULT_VP = Object.freeze({ width: 200, height: 120 });

function tinyBox(x = 0, y = 0, w = 10, h = 10) {
  return { x, y, w, h };
}

function orderScene(extraStyles = {}) {
  const c1 = el('div', { nodeId: 2 });
  const c2 = el('div', { nodeId: 3 });
  const card = el('div', { nodeId: 1, children: [c1, c2] });
  const rects = new Map([
    [card, { x: 0, y: 0, w: 100, h: 60 }],
    [c1, { x: 5, y: 5, w: 10, h: 10 }],
    [c2, { x: 20, y: 5, w: 10, h: 10 }],
  ]);
  const styles = new Map([
    [card, { bgColor: [0.5, 0.5, 0.5, 1], ...(extraStyles.card || {}) }],
    [c1, { bgColor: [1, 0, 0, 1], ...(extraStyles.c1 || {}) }],
    [c2, { bgColor: [0, 1, 0, 1], ...(extraStyles.c2 || {}) }],
  ]);
  return {
    card,
    c1,
    c2,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
  };
}

function singleCardScene({ cardStyle = {}, cardRect = { x: 0, y: 0, w: 100, h: 40 } } = {}) {
  const card = el('div', { nodeId: 1 });
  return {
    card,
    styleOf: (node) => (node === card ? { ...cardStyle } : null),
    layoutOf: (node) => (node === card ? { ...cardRect } : null),
  };
}

function richScene() {
  const label = textNode('Hi', 20);
  const child = el('div', { nodeId: 2, children: [label] });
  const img = { nodeId: 3, tagName: 'IMG', flags: 0, attributes: new Map([['src', 'hero.png']]), childNodes: [], parentNode: null };
  const root = el('div', { nodeId: 1, children: [child, img] });
  const rects = new Map([
    [root, { x: 0, y: 0, w: 100, h: 80 }],
    [child, { x: 10, y: 10, w: 50, h: 20 }],
    [label, { x: 12, y: 12, w: 24, h: 16 }],
    [img, { x: 0, y: 40, w: 32, h: 32 }],
  ]);
  const styles = new Map([
    [root, { bgColor: [0.2, 0.3, 0.4, 1], borderWidths: [1, 2, 3, 4], borderColor: [1, 0, 0, 1], borderStyle: 'solid', radius: [2, 1, 0, 3], opacity: 0.9 }],
    [child, { shadowRef: 0, opacity: 0.8 }],
    [label, { color: [0.9, 0.9, 0.1, 1] }],
  ]);
  const sideTables = {
    shadow: [{ x: 1, y: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5] }],
    transform: [[1, 0, 0, 1, 2, 3]],
  };
  const resourceMap = { 'hero.png': { page: 2, textureRef: 2, naturalWidth: 32, naturalHeight: 32 } };
  const textRunsProvider = (node) => {
    if (node !== label) return null;
    return {
      runs: [{
        text: 'Hi',
        rect: [12, 12, 24, 16],
        glyphs: [
          { rect: [12, 12, 12, 16], uvs: [0, 0, 0.5, 1], textureRef: 3 },
          { rect: [24, 12, 12, 16], uvs: [0.5, 0, 1, 1], textureRef: 3 },
        ],
      }],
    };
  };
  const boxExtrasOf = (node) => (node === child ? { backdropFilter: [{ type: 'blur', value: 2 }], clipPath: { type: 'inset' } } : null);
  return {
    root,
    label,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    textRunsProvider,
    sideTables,
    resourceMap,
    boxExtrasOf,
    viewport: { width: 200, height: 150, scrollX: 3, scrollY: 4 },
  };
}

test('normalizePseudoElementName accepts before/after spellings and rejects other pseudo-elements', () => {
  assert.equal(normalizePseudoElementName('::before'), '::before');
  assert.equal(normalizePseudoElementName(':before'), '::before');
  assert.equal(normalizePseudoElementName('before'), '::before');
  assert.equal(normalizePseudoElementName(' ::AFTER '), '::after');
  assert.equal(normalizePseudoElementName(':after'), '::after');
  assert.equal(normalizePseudoElementName('after'), '::after');
  assert.equal(normalizePseudoElementName('::placeholder'), null);
  assert.equal(normalizePseudoElementName('::first-line'), null);
  assert.equal(normalizePseudoElementName('::'), null);
  assert.equal(normalizePseudoElementName(''), null);
  assert.equal(normalizePseudoElementName(null), null);
  assert.equal(normalizePseudoElementName(42), null);
});

test('absent or empty pseudoElements leaves the render plan byte-identical and adds no pseudo fields', () => {
  const scene = richScene();
  const build = (extra) => buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    sideTables: scene.sideTables,
    resourceMap: scene.resourceMap,
    boxExtrasOf: scene.boxExtrasOf,
    viewport: scene.viewport,
    ...extra,
  });
  const baseline = build({});
  const baselineJson = JSON.stringify(baseline);
  assert.equal(baselineJson.includes('"pseudo"'), false);
  assert.ok(baseline.items.length >= 5, 'rich scene paints boxes, glyphs, shadow, backdrop and image');
  for (const extra of [
    { pseudoElements: undefined },
    { pseudoElements: null },
    { pseudoElements: [] },
    { pseudoElements: new Set() },
    { pseudoElements: new Map() },
    { pseudoElements: {} },
    { pseudoElements: () => null },
    { pseudoElements: () => [] },
    { pseudoElements: [{ originNode: scene.label, pseudo: '::before' }, null, 7] },
  ]) {
    const variant = build(extra);
    assert.equal(JSON.stringify(variant), baselineJson, `variant ${JSON.stringify(Object.keys(extra))} must match baseline`);
  }
});

test('::before paints after the origin box and before its children; ::after paints after the children', () => {
  const scene = orderScene();
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [
      { originNode: scene.card, pseudo: '::after', style: { bgColor: [1, 0, 1, 1] }, layoutBox: { x: 0, y: 0, w: 6, h: 6 }, order: 1 },
      { originNode: scene.card, pseudo: '::before', style: { bgColor: [0, 0, 1, 1] }, layoutBox: { x: 0, y: 0, w: 4, h: 4 }, order: 0 },
    ],
  });
  assert.deepEqual(plan.items.map((i) => [i.nodeId, i.role, i.pseudo || null]), [
    [1, 'background', null],
    [1, 'background', '::before'],
    [2, 'background', null],
    [3, 'background', null],
    [1, 'background', '::after'],
  ]);
  assert.deepEqual(plan.items[1].rect, [0, 0, 4, 4]);
  assert.deepEqual(plan.items[1].color, [0, 0, 1, 1]);
  assert.deepEqual(plan.items[4].rect, [0, 0, 6, 6]);
  assert.equal(Object.prototype.hasOwnProperty.call(plan.items[0], 'pseudo'), false, 'element items gain no pseudo field');
  assert.deepEqual(plan.boxes.map((b) => [b.nodeId, b.itemIndex, b.role, b.pseudo || null]), [
    [1, 0, 'background', null],
    [1, 1, 'background', '::before'],
    [2, 2, 'background', null],
    [3, 3, 'background', null],
    [1, 4, 'background', '::after'],
  ]);
});

test('a sole ::after descriptor paints after all origin content and carries origin node identity', () => {
  const scene = orderScene();
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{ originNode: scene.card, pseudo: ':after', style: { bgColor: [1, 0, 1, 1] }, layoutBox: [0, 0, 6, 6] }],
  });
  assert.deepEqual(plan.items.map((i) => [i.nodeId, i.pseudo || null]), [
    [1, null], [2, null], [3, null], [1, '::after'],
  ]);
  assert.equal(plan.items[3].role, 'background');
  assert.equal(plan.boxes[3].pseudo, '::after');
  assert.equal(plan.boxes[3].itemIndex, 3);
});

test('pseudo zIndex joins sibling ordering with ::before first and ::after last on ties', () => {
  const cNeg = el('div', { nodeId: 2 });
  const cPos1 = el('div', { nodeId: 3 });
  const cPos3 = el('div', { nodeId: 4 });
  const cZero = el('div', { nodeId: 5 });
  const card = el('div', { nodeId: 1, children: [cNeg, cPos1, cPos3, cZero] });
  const styles = new Map([
    [card, { bgColor: [0.5, 0.5, 0.5, 1] }],
    [cNeg, { bgColor: [1, 0, 0, 1], zIndex: -1 }],
    [cPos1, { bgColor: [0, 1, 0, 1], zIndex: 1 }],
    [cPos3, { bgColor: [0, 0, 1, 1], zIndex: 3 }],
    [cZero, { bgColor: [1, 1, 0, 1], zIndex: 0 }],
  ]);
  const rects = new Map([[card, { x: 0, y: 0, w: 100, h: 60 }]]);
  const rectOf = (n) => rects.get(n) || { x: 1, y: 1, w: 5, h: 5 };
  const plan = buildRenderPlan({
    root: card,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: rectOf,
    viewport: DEFAULT_VP,
    pseudoElements: [
      { originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 1, 1], zIndex: 2 }, layoutBox: tinyBox() },
      { originNode: card, pseudo: '::after', style: { bgColor: [0, 1, 1, 1], zIndex: -1 }, layoutBox: tinyBox() },
    ],
  });
  assert.deepEqual(plan.items.map((i) => [i.nodeId, i.pseudo || null]), [
    [1, null],
    [2, null],
    [1, '::after'],
    [5, null],
    [3, null],
    [1, '::before'],
    [4, null],
  ]);

  const tie = buildRenderPlan({
    root: card,
    styleOf: (n) => (n === card ? { bgColor: [0.5, 0.5, 0.5, 1] } : (n === cPos1 ? { bgColor: [0, 1, 0, 1], zIndex: 1 } : null)),
    layoutOf: rectOf,
    viewport: DEFAULT_VP,
    pseudoElements: [
      { originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 1, 1], zIndex: 1 }, layoutBox: tinyBox() },
      { originNode: card, pseudo: '::after', style: { bgColor: [0, 1, 1, 1], zIndex: 1 }, layoutBox: tinyBox() },
    ],
  });
  const tieTags = tie.items.map((i) => `${i.nodeId}:${i.pseudo || 'el'}`);
  assert.deepEqual(tieTags, ['1:el', '1:::before', '3:el', '1:::after'], 'equal z keeps ::before first and ::after last');
});

test('pseudo descriptors sort by order with deterministic input-position ties across permutations', () => {
  const scene = singleCardScene({ cardStyle: { bgColor: [0.5, 0.5, 0.5, 1] } });
  const red = { originNode: scene.card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(), order: 30 };
  const green = { originNode: scene.card, pseudo: '::before', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(), order: 10 };
  const blue = { originNode: scene.card, pseudo: '::before', style: { bgColor: [0, 0, 1, 1] }, layoutBox: tinyBox(), order: 20 };
  const yellow = { originNode: scene.card, pseudo: '::before', style: { bgColor: [1, 1, 0, 1] }, layoutBox: tinyBox(), order: 15 };
  const build = (pseudoElements) => buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements,
  });
  const expected = [
    [0.5, 0.5, 0.5, 1],
    [0, 1, 0, 1],
    [1, 1, 0, 1],
    [0, 0, 1, 1],
    [1, 0, 0, 1],
  ];
  const permutations = [
    [red, green, blue, yellow],
    [yellow, blue, green, red],
    [blue, red, yellow, green],
  ];
  const jsons = new Set();
  for (const permutation of permutations) {
    const plan = build(permutation);
    assert.deepEqual(plan.items.map((i) => i.color), expected);
    jsons.add(JSON.stringify(plan));
  }
  assert.equal(jsons.size, 1, 'descriptor permutation with explicit orders yields an identical plan');

  const d1 = { originNode: scene.card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(), order: 5 };
  const d2 = { originNode: scene.card, pseudo: '::before', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(), order: 5 };
  assert.deepEqual(build([d1, d2]).items.slice(1).map((i) => i.color), [[1, 0, 0, 1], [0, 1, 0, 1]]);
  assert.deepEqual(build([d2, d1]).items.slice(1).map((i) => i.color), [[0, 1, 0, 1], [1, 0, 0, 1]]);
  const noOrderA = { originNode: scene.card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() };
  const noOrderB = { originNode: scene.card, pseudo: '::before', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox() };
  assert.deepEqual(build([noOrderA, noOrderB]).items.slice(1).map((i) => i.color), [[1, 0, 0, 1], [0, 1, 0, 1]]);
  assert.deepEqual(JSON.stringify(build(permutations[0])), JSON.stringify(build(permutations[0])), 'same input rebuilds deterministically');
});

test('content text emits glyph items through the text provider path and mirrors textRuns', () => {
  const card = el('div', { nodeId: 1 });
  const calls = [];
  const textRunsProvider = (node, ctx) => {
    calls.push({ node, ctx });
    if (node.nodeType !== 3) return null;
    return {
      runs: [{
        text: node.textContent,
        rect: [ctx.rect.x, ctx.rect.y, 30, 20],
        glyphs: [
          { rect: [ctx.rect.x, ctx.rect.y, 10, 20], uvs: [0, 0, 0.25, 1], textureRef: 7 },
          { rect: [ctx.rect.x + 10, ctx.rect.y, 10, 20], uvs: [0.25, 0, 0.5, 1], textureRef: 7 },
        ],
      }],
    };
  };
  const descriptor = {
    originNode: card,
    pseudo: '::after',
    content: '"LOCKED"',
    style: { color: [1, 0, 0, 1], fontSize: 18, letterSpacing: 1, bgColor: [0, 0, 0, 0.5] },
    layoutBox: { x: 20, y: 30, w: 80, h: 20 },
  };
  const plan = buildRenderPlan({
    root: card,
    styleOf: (node) => (node === card ? { bgColor: [0.2, 0.2, 0.2, 1] } : null),
    layoutOf: (node) => (node === card ? { x: 0, y: 0, w: 120, h: 40 } : null),
    textRunsProvider,
    viewport: DEFAULT_VP,
    pseudoElements: [descriptor],
  });
  assert.deepEqual(plan.items.map((i) => i.kind), [RENDER_KIND.BOX, RENDER_KIND.BOX, RENDER_KIND.GLYPH, RENDER_KIND.GLYPH]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].node.nodeType, 3);
  assert.equal(calls[0].node.tagName, '#TEXT');
  assert.equal(calls[0].node.textContent, 'LOCKED');
  assert.equal(calls[0].node.nodeId, 1);
  assert.equal(calls[0].node.pseudo, '::after');
  assert.equal(calls[0].node.originNode, card);
  assert.equal(calls[0].ctx.pseudo, '::after');
  assert.equal(calls[0].ctx.originNode, card);
  assert.equal(calls[0].ctx.content, 'LOCKED');
  assert.equal(calls[0].ctx.descriptor, descriptor);
  assert.deepEqual(calls[0].ctx.rect, { x: 20, y: 30, w: 80, h: 20 });
  assert.equal(calls[0].ctx.style.fontSize, 18);
  assert.equal(calls[0].ctx.rawStyle, descriptor.style);
  assert.equal(plan.items[1].pseudo, '::after');
  assert.deepEqual(plan.items[1].rect, [20, 30, 80, 20]);
  for (const [offset, item] of [[2, plan.items[2]], [3, plan.items[3]]]) {
    assert.equal(item.role, 'glyph');
    assert.equal(item.nodeId, 1);
    assert.equal(item.pseudo, '::after');
    assert.deepEqual(item.color, [1, 0, 0, 1]);
    assert.equal(item.fontSize, 18);
    assert.equal(item.letterSpacing, 1);
    assert.equal(item.textureRef, 7);
    assert.equal(item.texOrAtlasPage, 7);
    assert.equal(item.opacity, 1);
    assert.deepEqual(item.text, 'LOCKED');
    assert.deepEqual(item.rect, [20 + (offset - 2) * 10, 30, 10, 20]);
  }
  assert.deepEqual(plan.items[2].glyphUvs, [0, 0, 0.25, 1]);
  assert.deepEqual(plan.textRuns, [{
    text: 'LOCKED',
    rect: [20, 30, 30, 20],
    glyphCount: 2,
    source: 'air',
    instanceIndex: 2,
    nodeId: 1,
    pseudo: '::after',
  }]);
  assert.equal(plan.boxes.some((b) => b.role === 'pseudo-content'), false, 'glyph runs replace the placeholder');
});

test('content text falls back to a placeholder box when no provider yields glyphs', () => {
  const scene = singleCardScene({ cardStyle: { bgColor: [0.5, 0.5, 0.5, 1], opacity: 0.8 }, cardRect: { x: 10, y: 10, w: 40, h: 20 } });
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::before',
      content: '"\\2022 "',
      style: { color: [1, 1, 0, 1], fontSize: 20, letterSpacing: 2, opacity: 0.5 },
      layoutBox: { x: 12, y: 14, w: 6, h: 6 },
    }],
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.pseudo]), [
    [RENDER_KIND.BOX, 'background', undefined],
    [RENDER_KIND.BOX, 'pseudo-content', '::before'],
  ]);
  const placeholder = plan.items[1];
  assert.equal(placeholder.nodeId, 1);
  assert.deepEqual(placeholder.rect, [12, 14, 6, 6]);
  assert.deepEqual(placeholder.radius, [0, 0, 0, 0]);
  assert.deepEqual(placeholder.color, [1, 1, 0, 0.4]);
  close(placeholder.opacity, 0.4);
  assert.equal(placeholder.placeholder, true);
  assert.equal(placeholder.text, '\u2022');
  assert.equal(placeholder.fontSize, 20);
  assert.equal(placeholder.letterSpacing, 2);
  assert.deepEqual(placeholder.extra, [0, 0, 0, 0]);
  assert.equal(placeholder.borderWidth, 0);
  assert.deepEqual(placeholder.borderColor, [0, 0, 0, 0]);
  assert.equal(placeholder.clipRect, null);
  assert.deepEqual(placeholder.matrix, [1, 0, 0, 1, 0, 0]);
  assert.equal(plan.textRuns.length, 0);
  const box = plan.boxes[1];
  assert.equal(box.nodeId, 1);
  assert.equal(box.itemIndex, 1);
  assert.equal(box.role, 'pseudo-content');
  assert.deepEqual(box.rect, [12, 14, 6, 6]);
  assert.deepEqual(box.radius, [0, 0, 0, 0]);
  assert.deepEqual(box.color, [1, 1, 0, 0.4]);
  assert.deepEqual(box.borderColor, [0, 0, 0, 0]);
  assert.equal(box.borderWidth, 0);
  assert.equal(box.text, '\u2022');
  assert.equal(box.placeholder, true);
  assert.equal(box.pseudo, '::before');
});

test('content decoding handles CSS string literals, keywords, unresolvable functions and text override', () => {
  const scene = singleCardScene();
  const planFor = (pseudo) => buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::before',
      style: { color: [1, 1, 1, 1] },
      layoutBox: tinyBox(),
      ...pseudo,
    }],
  });
  const textOf = (pseudo) => {
    const items = planFor(pseudo).items;
    return items.length === 0 ? null : items[0].text;
  };
  assert.equal(textOf({ content: '"a" "b"' }), 'ab');
  assert.equal(textOf({ content: "'quoted'" }), 'quoted');
  assert.equal(textOf({ content: 'plain text' }), 'plain text');
  assert.equal(textOf({ content: '"\\41 B"' }), 'AB');
  assert.equal(textOf({ content: '"a\\"b"' }), 'a"b');
  assert.equal(textOf({ content: '"css"', text: 'override' }), 'override');
  assert.equal(textOf({ content: 'none' }), null);
  assert.equal(textOf({ content: 'normal' }), null);
  assert.equal(textOf({ content: 'open-quote' }), null);
  assert.equal(textOf({ content: '""' }), null);
  assert.equal(textOf({ content: 'attr(data-label)' }), null);
  assert.equal(textOf({ content: 'counter(item)' }), null);
  assert.equal(textOf({ content: 'url(icon.png)' }), null);
  assert.equal(textOf({ content: '   ' }), null);
  assert.equal(planFor({ content: 'none' }).boxes.length, 0);
});

test('descriptor runs or glyphs paint content without calling the text provider', () => {
  const card = el('div', { nodeId: 1 });
  let providerCalls = 0;
  const plan = buildRenderPlan({
    root: card,
    styleOf: () => null,
    layoutOf: () => ({ x: 0, y: 0, w: 60, h: 20 }),
    textRunsProvider: () => {
      providerCalls += 1;
      throw new Error('provider must not be called when runs are supplied');
    },
    viewport: DEFAULT_VP,
    pseudoElements: [
      {
        originNode: card,
        pseudo: '::before',
        style: { color: [0, 1, 0, 1] },
        layoutBox: { x: 0, y: 0, w: 20, h: 10 },
        runs: {
          runs: [{
            text: 'RUN',
            rect: [0, 0, 20, 10],
            glyphs: [{ rect: [0, 0, 10, 10], uvs: [0, 0, 0.5, 1], textureRef: 2 }],
          }],
        },
      },
      {
        originNode: card,
        pseudo: '::after',
        style: { color: [0, 0, 1, 1] },
        layoutBox: { x: 30, y: 0, w: 20, h: 10 },
        glyphs: [{ rect: [30, 0, 10, 10], uvs: [0, 0, 0.5, 1], textureRef: 3 }],
      },
    ],
  });
  assert.equal(providerCalls, 0);
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.pseudo, i.text]), [
    [RENDER_KIND.GLYPH, 'glyph', '::before', 'RUN'],
    [RENDER_KIND.GLYPH, 'glyph', '::after', ''],
  ]);
  assert.deepEqual(plan.items[0].color, [0, 1, 0, 1]);
  assert.deepEqual(plan.items[1].color, [0, 0, 1, 1]);
  assert.equal(plan.items[0].textureRef, 2);
  assert.equal(plan.items[1].textureRef, 3);
  assert.equal(plan.items[0].nodeId, 1);
  assert.deepEqual(plan.textRuns.map((r) => [r.text, r.pseudo, r.nodeId, r.glyphCount]), [
    ['RUN', '::before', 1, 1],
    ['', '::after', 1, 1],
  ]);
});

test('pseudo colors, borders, radius and opacity accumulate with the origin chain', () => {
  const scene = singleCardScene({ cardStyle: { opacity: 0.5 } });
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [
      {
        originNode: scene.card,
        pseudo: '::before',
        style: {
          bgColor: [1, 0, 0, 0.8],
          borderColor: [0, 1, 0, 1],
          borderWidths: [1, 2, 3, 4],
          borderStyle: 'solid',
          radius: [1, 2, 3, 4],
          opacity: 0.5,
        },
        layoutBox: { x: 5, y: 5, w: 30, h: 20 },
      },
      {
        originNode: scene.card,
        pseudo: '::after',
        style: { borderColor: [0, 0, 1, 1], borderWidth: 2, borderStyle: 'dashed' },
        layoutBox: { x: 40, y: 5, w: 10, h: 10 },
      },
    ],
  });
  assert.deepEqual(plan.items.map((i) => [i.role, i.pseudo]), [
    ['background', '::before'],
    ['border', '::after'],
  ]);
  const bg = plan.items[0];
  assert.equal(bg.kind, RENDER_KIND.BOX);
  assert.deepEqual(bg.radius, [1, 2, 3, 4]);
  close(bg.opacity, 0.25);
  close(bg.color[3], 0.2);
  assert.deepEqual(bg.color.slice(0, 3), [1, 0, 0]);
  close(bg.borderColor[3], 0.25);
  assert.deepEqual(bg.borderColor.slice(0, 3), [0, 1, 0]);
  assert.equal(bg.borderWidth, 4);
  assert.deepEqual(bg.extra, [4, 0, 0, 0]);
  assert.deepEqual(bg.rect, [5, 5, 30, 20]);
  assert.equal(bg.auxHandle, -1);
  assert.equal(bg.flags, 0);
  assert.equal(bg.clipRect, null);
  assert.equal(bg.textureRef, null);

  const border = plan.items[1];
  assert.deepEqual(border.color, [0, 0, 0, 0]);
  close(border.opacity, 0.5);
  close(border.borderColor[3], 0.5);
  assert.equal(border.borderWidth, 2);
  assert.deepEqual(border.extra, [2, 0, 0, 0]);
  assert.deepEqual(border.radius, [0, 0, 0, 0]);
  assert.deepEqual(border.rect, [40, 5, 10, 10]);

  assert.equal(plan.boxes[0].pseudo, '::before');
  assert.equal(plan.boxes[0].itemIndex, 0);
  assert.equal(plan.boxes[1].role, 'border');
  assert.equal(plan.boxes[1].pseudo, '::after');
});

test('pseudo visibility inherits or overrides origin visibility and display none skips painting', () => {
  const scene = singleCardScene({ cardStyle: { visibility: 'hidden', bgColor: [1, 0, 0, 1] }, cardRect: { x: 0, y: 0, w: 50, h: 30 } });
  const build = (cardStyle, pseudoStyle, extra = {}) => buildRenderPlan({
    root: scene.card,
    styleOf: (node) => (node === scene.card ? { ...cardStyle } : null),
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::before',
      style: pseudoStyle,
      layoutBox: { x: 0, y: 0, w: 10, h: 10 },
      ...extra,
    }],
  });
  const pseudoCount = (cardStyle, pseudoStyle, extra = {}) => build(cardStyle, pseudoStyle, extra).items.filter((i) => i.pseudo).length;
  assert.equal(build({ visibility: 'hidden', bgColor: [1, 0, 0, 1] }, { bgColor: [0, 1, 0, 1] }).items.length, 0);
  const override = build({ visibility: 'hidden', bgColor: [1, 0, 0, 1] }, { bgColor: [0, 1, 0, 1], visibility: 'visible' });
  assert.deepEqual(override.items.map((i) => [i.pseudo, i.color]), [['::before', [0, 1, 0, 1]]]);
  const hiddenPseudo = build({ bgColor: [1, 0, 0, 1] }, { bgColor: [0, 1, 0, 1], visibility: 'hidden' });
  assert.equal(pseudoCount({ bgColor: [1, 0, 0, 1] }, { bgColor: [0, 1, 0, 1], visibility: 'hidden' }), 0);
  assert.deepEqual(hiddenPseudo.items.map((i) => i.pseudo || null), [null], 'origin box still paints while its pseudo is hidden');
  assert.equal(pseudoCount({ bgColor: [1, 0, 0, 1] }, { bgColor: [0, 1, 0, 1], display: 'none' }), 0);
  assert.equal(build({ display: 'none', bgColor: [1, 0, 0, 1] }, { bgColor: [0, 1, 0, 1] }).items.length, 0);
  const contentHidden = build({ visibility: 'hidden' }, { bgColor: [0, 1, 0, 1], color: [1, 1, 1, 1] }, { content: 'X' });
  assert.equal(contentHidden.items.length, 0, 'inherited hidden suppresses placeholder content too');
});

test('descriptors for unattached origins, display none origins and unsupported pseudos emit nothing', () => {
  const scene = singleCardScene({ cardStyle: { bgColor: [0.5, 0.5, 0.5, 1] } });
  const orphan = el('div', { nodeId: 99 });
  const hiddenRoot = el('div', { nodeId: 50 });
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: (node) => (node === scene.card ? { bgColor: [0.5, 0.5, 0.5, 1] } : (node === hiddenRoot ? { display: 'none' } : null)),
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [
      { originNode: orphan, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() },
      { originNode: scene.card, pseudo: '::placeholder', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() },
      { originNode: scene.card, pseudo: '::marker', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() },
      { originNode: scene.card, pseudo: 'nonsense', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() },
      { pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() },
    ],
  });
  assert.deepEqual(plan.items.map((i) => [i.nodeId, i.pseudo || null]), [[1, null]]);
  const hiddenCard = el('div', { nodeId: 60 });
  const hiddenParent = el('div', { nodeId: 61, children: [hiddenCard] });
  const hiddenPlan = buildRenderPlan({
    root: hiddenParent,
    styleOf: (node) => (node === hiddenParent ? {} : { display: 'none' }),
    layoutOf: () => ({ x: 0, y: 0, w: 20, h: 20 }),
    viewport: DEFAULT_VP,
    pseudoElements: [{ originNode: hiddenCard, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox() }],
  });
  assert.equal(hiddenPlan.items.length, 0);
});

test('pseudo clipRect comes from origin overflow clip intersected with ancestor clip and scroll', () => {
  const child = el('div', { nodeId: 2 });
  const root = el('div', { nodeId: 1, children: [child] });
  const rects = new Map([
    [root, { x: 0, y: 0, w: 60, h: 60 }],
    [child, { x: 40, y: 10, w: 30, h: 30 }],
  ]);
  const styles = new Map([
    [root, { overflowX: 'hidden', overflowY: 'hidden' }],
    [child, { overflowX: 'hidden', overflowY: 'hidden', borderWidths: [2, 2, 2, 2], borderColor: [0, 0, 0, 1], borderStyle: 'solid', bgColor: [0.2, 0.2, 0.2, 1] }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: { width: 100, height: 100, scrollX: 4, scrollY: 6 },
    pseudoElements: [{
      originNode: child,
      pseudo: '::before',
      content: 'x',
      style: { bgColor: [1, 0, 0, 1], borderColor: [0, 0, 1, 1], borderWidth: 1, borderStyle: 'solid', color: [1, 1, 1, 1] },
      layoutBox: { x: 50, y: 0, w: 40, h: 20 },
    }],
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.pseudo || null]), [
    [RENDER_KIND.BOX, 'background', null],
    [RENDER_KIND.BOX, 'background', '::before'],
    [RENDER_KIND.BOX, 'pseudo-content', '::before'],
  ]);
  assert.deepEqual(plan.items[0].rect, [36, 4, 30, 30]);
  assert.deepEqual(plan.items[0].clipRect, [-4, -6, 60, 60], 'origin box clips against ancestor clips only');
  assert.deepEqual(plan.items[1].rect, [46, -6, 40, 20], 'pseudo box keeps its full rect');
  assert.deepEqual(plan.items[1].clipRect, [38, 6, 18, 26], 'clip = child content box intersect root clip minus scroll');
  // M625: placeholder content anchors at the pseudo content box (border-box inset by the
  // pseudo border width 1 on every side), while the background box keeps the full rect.
  assert.deepEqual(plan.items[2].rect, [47, -5, 38, 18]);
  assert.deepEqual(plan.items[2].clipRect, [38, 6, 18, 26]);
  assert.equal(plan.boxes[1].pseudo, '::before');
  assert.equal(plan.boxes[2].role, 'pseudo-content');
});

test('descriptor clipRect intersects the origin clip and off-clip pseudo boxes emit nothing', () => {
  const scene = singleCardScene({
    cardStyle: { overflowX: 'hidden', overflowY: 'hidden' },
    cardRect: { x: 10, y: 10, w: 50, h: 50 },
  });
  const clipped = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::before',
      style: { bgColor: [1, 0, 0, 1] },
      layoutBox: { x: 20, y: 20, w: 40, h: 40 },
      clipRect: { x: 40, y: 15, w: 10, h: 30 },
    }],
  });
  assert.equal(clipped.items.length, 1);
  assert.deepEqual(clipped.items[0].rect, [20, 20, 40, 40]);
  assert.deepEqual(clipped.items[0].clipRect, [40, 15, 10, 30]);

  for (const descriptor of [
    { originNode: scene.card, pseudo: '::before', content: 'off', style: { bgColor: [1, 0, 0, 1] }, layoutBox: { x: 100, y: 100, w: 10, h: 10 } },
    { originNode: scene.card, pseudo: '::before', content: 'off', style: { bgColor: [1, 0, 0, 1] }, layoutBox: { x: 20, y: 20, w: 10, h: 10 }, clipRect: { x: 100, y: 100, w: 5, h: 5 } },
    { originNode: scene.card, pseudo: '::before', content: 'off', style: { color: [1, 1, 1, 1] }, layoutBox: { x: 100, y: 100, w: 0, h: 10 } },
  ]) {
    const empty = buildRenderPlan({
      root: scene.card,
      styleOf: scene.styleOf,
      layoutOf: scene.layoutOf,
      viewport: DEFAULT_VP,
      pseudoElements: [descriptor],
    });
    assert.equal(empty.items.length, 0, `descriptor ${JSON.stringify(descriptor.layoutBox)} must emit nothing`);
  }
});

test('layoutBox falls back to the origin rect and accepts array, width/height and invalid boxes', () => {
  const scene = singleCardScene({
    cardStyle: { bgColor: [0.5, 0.5, 0.5, 1] },
    cardRect: { x: 10, y: 20, w: 100, h: 40 },
  });
  const build = (layoutBox) => buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: { width: 300, height: 200, scrollX: 5, scrollY: 7 },
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::before',
      style: { bgColor: [1, 0, 0, 1] },
      ...(layoutBox === 'omit' ? {} : { layoutBox }),
    }],
  });
  const pseudoRect = (plan) => plan.items.find((i) => i.pseudo === '::before').rect;
  assert.deepEqual(pseudoRect(build('omit')), [5, 13, 100, 40]);
  assert.deepEqual(pseudoRect(build(null)), [5, 13, 100, 40]);
  assert.deepEqual(pseudoRect(build([2, 4, 8, 16])), [-3, -3, 8, 16]);
  assert.deepEqual(pseudoRect(build({ x: 1, y: 2, width: 3, height: 4 })), [-4, -5, 3, 4]);
  assert.deepEqual(pseudoRect(build({ x: Number.NaN, y: 0, w: 10, h: 10 })), [5, 13, 100, 40]);
  assert.equal(build({ x: 1, y: 2, w: -5, h: 10 }).items.filter((i) => i.pseudo).length, 0, 'negative boxes skip pseudo paint');
  assert.equal(build({ x: 1, y: 2, w: 0, h: 10 }).items.filter((i) => i.pseudo).length, 0, 'zero-width boxes skip pseudo paint');
});

test('pseudo box paint shares gradient, shadow, transform and background-image side tables', () => {
  const sideTables = {
    shadow: [{ x: 2, y: 3, blur: 4, spread: 1, color: [0, 0, 0, 0.5] }],
    gradient: [{ kind: 'linear', angle: 90, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] }],
    transform: [[2, 0, 0, 2, 5, 6]],
  };
  const resourceMap = { 'bar.png': { page: 2, textureRef: 2 } };
  const scene = singleCardScene({ cardRect: { x: 0, y: 0, w: 40, h: 20 } });
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    sideTables,
    resourceMap,
    viewport: DEFAULT_VP,
    pseudoElements: [
      {
        originNode: scene.card,
        pseudo: '::before',
        style: { shadowRef: 0, gradRef: 0, transformRef: 0, radius: [2, 0, 0, 2] },
        layoutBox: { x: 0, y: 0, w: 20, h: 10 },
      },
      {
        originNode: scene.card,
        pseudo: '::after',
        style: { bgImageResId: 'bar.png' },
        layoutBox: { x: 20, y: 0, w: 20, h: 10 },
      },
    ],
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.pseudo]), [
    [RENDER_KIND.BOX, 'shadow', '::before'],
    [RENDER_KIND.LINEAR_GRAD, 'gradient', '::before'],
    [RENDER_KIND.TEXTURE_QUAD, 'background-image', '::after'],
  ]);
  const shadow = plan.items[0];
  assert.equal(shadow.nodeId, 1);
  assert.deepEqual(shadow.rect, [0, 0, 20, 10]);
  assert.deepEqual(shadow.radius, [2, 0, 0, 2]);
  assert.deepEqual(shadow.color, [0, 0, 0, 0.5]);
  assert.deepEqual(shadow.matrix, [2, 0, 0, 2, 5, 6]);
  assert.equal(shadow.auxHandle, 0);
  assert.equal(shadow.flags, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.deepEqual(shadow.extra, [4, 1, 2, 3]);
  assert.deepEqual(shadow.shadow, { x: 2, y: 3, blur: 4, spread: 1, color: [0, 0, 0, 0.5] });
  assert.equal(plan.boxes.some((b) => b.role === 'shadow'), false);

  const gradient = plan.items[1];
  assert.deepEqual(gradient.rect, [0, 0, 20, 10]);
  assert.deepEqual(gradient.matrix, [2, 0, 0, 2, 5, 6]);
  assert.equal(gradient.auxHandle, 0);
  assert.deepEqual(gradient.extra, [90, 0, 2, 0]);
  assert.equal(gradient.gradient.kind, 'linear');
  assert.equal(gradient.gradient.stops.length, 2);
  assert.equal(plan.gradTable.stopCount, 2);
  assert.deepEqual(Array.from(plan.gradTable.data.slice(0, 16)), [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);

  const bgImage = plan.items[2];
  assert.deepEqual(bgImage.rect, [20, 0, 20, 10]);
  assert.equal(bgImage.textureRef, 2);
  assert.equal(bgImage.texOrAtlasPage, 2);
  assert.deepEqual(bgImage.uvRect, [0, 0, 1, 1]);
  assert.equal(bgImage.resourceId, 'bar.png');
  assert.equal(bgImage.src, 'bar.png');
  assert.deepEqual(plan.images, [{
    nodeId: 1,
    itemIndex: 2,
    rect: [20, 0, 20, 10],
    resourceId: 'bar.png',
    textureRef: 2,
    src: 'bar.png',
    uvRect: [0, 0, 1, 1],
    pseudo: '::after',
  }]);
  assert.deepEqual(plan.texturePages, [0, 2]);
});

test('boxExtras metadata and backdrop blur flow through the shared normalizeStyle path', () => {
  const scene = singleCardScene();
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::after',
      style: { bgColor: [0, 0, 0, 0.2], radius: [1, 1, 1, 1] },
      layoutBox: { x: 0, y: 0, w: 30, h: 20 },
      boxExtras: {
        clipPath: { type: 'circle' },
        filter: [{ type: 'brightness', value: 0.5 }],
        backdropFilter: [{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }],
        fontVariantNumeric: ['tabular-nums'],
        animation: 'spin 1s',
        transition: 'opacity 1s',
      },
    }],
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    // M1420 CSS backdrop-filter order: the blur snapshot is emitted before
    // this element's own background/border/shadow paint.
    [RENDER_KIND.BACKDROP_BLUR, 'backdrop-blur'],
    [RENDER_KIND.BOX, 'background'],
    // M851: the brightness(0.5) filter now paints (LAYER_QUAD composite after
    // the element's own paint + backdrop-blur, before descendants).
    [RENDER_KIND.LAYER_QUAD, 'filter'],
  ]);
  const bg = plan.items[1];
  assert.equal(bg.pseudo, '::after');
  assert.deepEqual(bg.clipPath, { type: 'circle' });
  assert.deepEqual(bg.filter, [{ type: 'brightness', value: 0.5 }]);
  assert.deepEqual(bg.backdropFilter, [{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }]);
  assert.deepEqual(bg.fontVariantNumeric, ['tabular-nums']);
  assert.equal('animation' in bg, false);
  const blur = plan.items[0];
  assert.equal(blur.pseudo, '::after');
  assert.equal(blur.blur, 5);
  assert.equal(blur.backdropBlur, 5);
  assert.deepEqual(blur.bounds, [0, 0, 30, 20]);
  assert.deepEqual(blur.rect, [0, 0, 30, 20]);
  assert.deepEqual(blur.extra, [5, 0, 0, 0]);
  assert.deepEqual(blur.uvRect, [0, 0, 1, 1]);
  assert.deepEqual(blur.backdrop, { blur: 5, radius: [1, 1, 1, 1] });
  assert.deepEqual(plan.backdropBlurs, [{
    nodeId: 1,
    itemIndex: 0,
    bounds: [0, 0, 30, 20],
    rect: [0, 0, 30, 20],
    radius: [1, 1, 1, 1],
    blur: 5,
    opacity: 1,
    pseudo: '::after',
  }]);
  assert.equal(plan.items[plan.backdropBlurs[0].itemIndex].kind, RENDER_KIND.BACKDROP_BLUR, 'mirror itemIndex indexes the BACKDROP_BLUR item');
  // M851: brightness(0.5) paints as the pseudo filter composite item.
  const filterItem = plan.items[2];
  assert.equal(filterItem.pseudo, '::after');
  assert.deepEqual(filterItem.filterState.steps.map((s) => s.name), ['brightness']);
  assert.equal(plan.filters.length, 1);
  assert.equal(plan.filters[0].itemIndex, 2);
  assert.equal(plan.filters[0].pseudo, '::after');
  assert.equal(plan.boxes[0].pseudo, '::after');
  assert.equal(plan.boxes[0].itemIndex, 1, 'background box mirror follows the shifted emission slot');
});

test('pseudoBoxExtrasOf feeds pseudo extras without applying the element boxExtrasOf record', () => {
  const scene = singleCardScene({ cardStyle: { bgColor: [0.2, 0.2, 0.2, 1] } });
  const calls = [];
  const descriptorBefore = {
    originNode: scene.card,
    pseudo: '::before',
    style: { bgColor: [1, 0, 0, 1] },
    layoutBox: tinyBox(),
  };
  const descriptorAfter = {
    originNode: scene.card,
    pseudo: '::after',
    style: { bgColor: [0, 0, 1, 1] },
    layoutBox: tinyBox(20, 0),
    boxExtras: { clipPath: { type: 'ellipse' } },
  };
  const plan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    boxExtrasOf: () => ({ clipPath: { type: 'polygon' } }),
    pseudoBoxExtrasOf: (node, pseudo) => {
      calls.push([node, pseudo]);
      return { clipPath: { type: 'inset' }, fontVariantNumeric: ['oldstyle-nums'] };
    },
    pseudoElements: [descriptorBefore, descriptorAfter],
  });
  assert.deepEqual(calls, [[scene.card, '::before']]);
  assert.equal(plan.items.length, 3);
  assert.equal(plan.items[0].pseudo, undefined, 'element background uses the element boxExtrasOf record');
  assert.deepEqual(plan.items[0].clipPath, { type: 'polygon' });
  const beforeItem = plan.items.find((i) => i.pseudo === '::before');
  assert.deepEqual(beforeItem.clipPath, { type: 'inset' });
  assert.deepEqual(beforeItem.fontVariantNumeric, ['oldstyle-nums']);
  const afterItem = plan.items.find((i) => i.pseudo === '::after');
  assert.deepEqual(afterItem.clipPath, { type: 'ellipse' });
  assert.equal(afterItem.fontVariantNumeric, undefined);
});

test('preparePseudoElements enumerates non-null before/after styles in pre-order with minimal defaults', () => {
  const p = el('p', { nodeId: 11 });
  const aside = el('aside', { nodeId: 12 });
  const section = el('section', { nodeId: 10, children: [p, aside] });
  const root = doc([section]);
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: 'section::before', declarations: { backgroundColor: 'red' } },
    { selector: 'section::after', declarations: { backgroundColor: 'blue' } },
    { selector: 'p::before', declarations: { content: '"x"', color: 'green' } },
    { selector: 'p::placeholder', declarations: { color: 'red' } },
  ]);
  const vp = { width: 400, height: 300 };
  const res = resolver.resolveTree(root, { viewport: vp });
  const calls = [];
  const descriptors = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => {
      calls.push([node, pseudo]);
      return resolver.resolvePseudo(node, pseudo, { viewport: vp });
    },
  });
  assert.deepEqual(calls.map(([node, pseudo]) => [node.nodeId, pseudo]), [
    [10, '::before'], [10, '::after'], [11, '::before'], [11, '::after'], [12, '::before'], [12, '::after'],
  ]);
  assert.deepEqual(descriptors.map((d) => [d.originNode.nodeId, d.pseudo, d.order]), [
    [10, '::before', 0],
    [10, '::after', 1],
    [11, '::before', 2],
  ]);
  for (const d of descriptors) {
    assert.equal(d.layoutBox, null);
    assert.equal(d.content, '');
    assert.ok(d.style && d.style.f32 && d.style.u32, 'StyleRecord is carried verbatim');
    assert.equal(Object.prototype.hasOwnProperty.call(d, 'boxExtras'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(d, 'runs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(d, 'clipRect'), false);
  }
  const layoutRects = new Map([[section.nodeId, { x: 0, y: 0, w: 100, h: 50 }], [p.nodeId, { x: 0, y: 0, w: 80, h: 20 }], [aside.nodeId, { x: 0, y: 20, w: 80, h: 20 }]]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => res.styles.get(node) || null,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    layoutOf: (node) => layoutRects.get(node.nodeId) || null,
    sideTables: res.sideTables,
    viewport: vp,
    pseudoElements: descriptors,
  });
  assert.deepEqual(plan.items.map((i) => [i.nodeId, i.pseudo, i.role]), [
    [10, '::before', 'background'],
    [10, '::after', 'background'],
  ]);
  assert.deepEqual(plan.items[0].rect, [0, 0, 100, 50], 'null layoutBox falls back to the origin rect');
  assert.deepEqual(plan.items[0].color, [1, 0, 0, 1]);
  assert.deepEqual(plan.items[1].color, [0, 0, 1, 1]);
});

test('preparePseudoElements honors layoutPseudoBox, contentOf, wrappers, boxExtras, runs and clipRect', () => {
  const leaf = el('span', { nodeId: 2 });
  const card = el('div', { nodeId: 1, children: [leaf] });
  const root = doc([card]);
  const styles = new Map([
    [card, {
      '::before': { bgColor: [1, 0, 0, 1] },
      '::after': { bgColor: [0, 0, 1, 1] },
    }],
    [leaf, { '::before': { bgColor: [0, 1, 0, 1] } }],
  ]);
  const boxCalls = [];
  const descriptors = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => styles.get(node)?.[pseudo] || null,
    layoutPseudoBox: (node, pseudo, style) => {
      assert.ok(style && typeof style === 'object');
      return node === card && pseudo === '::before' ? { x: 1, y: 2, width: 3, height: 4 } : null;
    },
    contentOf: (node, pseudo) => (node === card && pseudo === '::after' ? { content: 'from-contentOf' } : null),
    boxExtrasOf: (node, pseudo) => {
      boxCalls.push([node.nodeId, pseudo]);
      return pseudo === '::before' ? { clipPath: { type: 'circle' } } : null;
    },
  });
  assert.deepEqual(descriptors.map((d) => [d.originNode.nodeId, d.pseudo, d.order]), [
    [1, '::before', 0],
    [1, '::after', 1],
    [2, '::before', 2],
  ]);
  assert.deepEqual(descriptors[0].layoutBox, { x: 1, y: 2, w: 3, h: 4 });
  assert.equal(descriptors[0].content, '');
  assert.deepEqual(descriptors[0].boxExtras, { clipPath: { type: 'circle' } });
  assert.equal(descriptors[1].layoutBox, null);
  assert.equal(descriptors[1].content, 'from-contentOf');
  assert.equal(Object.prototype.hasOwnProperty.call(descriptors[1], 'boxExtras'), false);
  assert.equal(descriptors[2].layoutBox, null);
  assert.equal(descriptors[2].content, '');
  assert.deepEqual(boxCalls, [[1, '::before'], [1, '::after'], [2, '::before']]);

  const styleRecord = createStyleRecord();
  writeStyleF32(styleRecord, STYLE_U32.BG_COLOR_R, 1);
  writeStyleF32(styleRecord, STYLE_U32.BG_COLOR_A, 1);
  const wrapped = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => {
      if (node !== card || pseudo !== '::before') return null;
      return {
        style: styleRecord,
        content: '"wrapped"',
        layoutBox: [5, 6, 7, 8],
        boxExtras: { fontVariantNumeric: ['slashed-zero'] },
        runs: [{ text: 'R' }],
        clipRect: { x: 1, y: 1, w: 2, h: 2 },
      };
    },
    layoutPseudoBox: () => {
      throw new Error('wrapper layoutBox must win');
    },
    contentOf: () => {
      throw new Error('wrapper content must win');
    },
    boxExtrasOf: () => {
      throw new Error('wrapper boxExtras must win');
    },
  });
  assert.equal(wrapped.length, 1);
  assert.equal(wrapped[0].style, styleRecord);
  assert.equal(wrapped[0].content, '"wrapped"');
  assert.deepEqual(wrapped[0].layoutBox, { x: 5, y: 6, w: 7, h: 8 });
  assert.deepEqual(wrapped[0].boxExtras, { fontVariantNumeric: ['slashed-zero'] });
  assert.deepEqual(wrapped[0].runs, [{ text: 'R' }]);
  assert.deepEqual(wrapped[0].clipRect, { x: 1, y: 1, w: 2, h: 2 });

  const nullBox = preparePseudoElements({ tagName: 'DIV' }, {
    getPseudoStyle: () => ({ style: { color: [0, 0, 0, 1] }, text: 'T', layoutBox: null }),
    layoutPseudoBox: () => {
      throw new Error('explicit wrapper layoutBox: null must not fall back');
    },
  });
  assert.deepEqual(nullBox.map((d) => [d.pseudo, d.content, d.layoutBox]), [['::before', 'T', null], ['::after', 'T', null]]);

  const plain = preparePseudoElements({ tagName: 'DIV' }, {
    getPseudoStyle: (node, pseudo) => (pseudo === '::before' ? { bgColor: [1, 0, 0, 1], content: 'plain-content' } : null),
    layoutPseudoBox: () => ({ x: Number.NaN }),
  });
  assert.equal(plain.length, 1);
  assert.equal(plain[0].content, 'plain-content');
  assert.equal(plain[0].layoutBox, null, 'invalid layoutPseudoBox results normalize to null');
});

test('preparePseudoElements validates root and getPseudoStyle', () => {
  assert.throws(() => preparePseudoElements(null, { getPseudoStyle: () => null }), TypeError);
  assert.throws(() => preparePseudoElements({ tagName: 'DIV' }, {}), TypeError);
  assert.throws(() => preparePseudoElements({ tagName: 'DIV' }), TypeError);
  assert.deepEqual(preparePseudoElements({ tagName: 'DIV' }, { getPseudoStyle: () => null }), []);
  assert.deepEqual(preparePseudoElements(textNode('lonely'), { getPseudoStyle: () => ({ color: [0, 0, 0, 1] }) }), []);
});

test('real StyleResolver resolvePseudo descriptors paint card bars, bullets and locked labels end to end', () => {
  const bullet = el('span', { nodeId: 2 });
  const card = el('div', { nodeId: 1, children: [bullet] });
  const root = doc([card]);
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: 'div', declarations: { backgroundColor: 'rgb(10, 20, 30)', color: 'rgb(200, 200, 200)', width: '100px', height: '50px' } },
    { selector: 'div::before', declarations: { display: 'block', content: '"\\2022"', backgroundColor: 'rgb(255, 0, 0)', width: '8px', height: '8px' } },
    { selector: 'div::after', declarations: { display: 'block', content: '"LOCKED"', color: 'rgb(0, 255, 0)', backgroundColor: 'rgb(0, 0, 255)', border: '1px solid rgb(255, 255, 0)', width: '60px', height: '20px', fontSize: '12px' } },
    { selector: 'span::before', declarations: { content: 'none' } },
  ]);
  const vp = { width: 400, height: 300 };
  const res = resolver.resolveTree(root, { viewport: vp });
  const rects = new Map([
    [card, { x: 10, y: 20, w: 100, h: 50 }],
    [bullet, { x: 20, y: 30, w: 20, h: 10 }],
  ]);
  const contents = new Map([[card, { '::before': '"\\2022 "', '::after': '"LOCKED"' }]]);
  const layoutPseudoBox = (node, pseudo) => {
    if (node === card && pseudo === '::before') return { x: 12, y: 22, width: 8, height: 8 };
    if (node === card && pseudo === '::after') return { x: 40, y: 40, w: 60, h: 20 };
    return null;
  };
  const descriptors = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => resolver.resolvePseudo(node, pseudo, { viewport: vp }),
    getPseudoContent: (node, pseudo) => contents.get(node)?.[pseudo],
    layoutPseudoBox,
  });
  assert.deepEqual(descriptors.map((d) => [d.originNode.nodeId, d.pseudo, d.order, d.content, d.layoutBox && d.layoutBox.w]), [
    [1, '::before', 0, '"\\2022 "', 8],
    [1, '::after', 1, '"LOCKED"', 60],
    [2, '::before', 2, '', null],
  ]);
  const providerCalls = [];
  const textRunsProvider = (node, ctx) => {
    if (node.nodeType !== 3) return null;
    providerCalls.push({ node, ctx });
    if (node.pseudo !== '::after') return null;
    return {
      runs: [{
        text: node.textContent,
        rect: [ctx.rect.x, ctx.rect.y, 60, 20],
        glyphs: [
          { rect: [ctx.rect.x, ctx.rect.y, 30, 20], uvs: [0, 0, 0.5, 1], textureRef: 4 },
          { rect: [ctx.rect.x + 30, ctx.rect.y, 30, 20], uvs: [0.5, 0, 1, 1], textureRef: 4 },
        ],
      }],
    };
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => res.styles.get(node) || null,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    layoutOf: (node) => rects.get(node) || null,
    textRunsProvider,
    sideTables: res.sideTables,
    viewport: vp,
    pseudoElements: descriptors,
  });
  assert.equal(providerCalls.length, 2, 'only non-empty contents reach the provider');
  assert.deepEqual(providerCalls.map((c) => [c.ctx.pseudo, c.ctx.content]), [['::before', '\u2022'], ['::after', 'LOCKED']]);
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.nodeId, i.pseudo || null]), [
    [RENDER_KIND.BOX, 'background', 1, null],
    [RENDER_KIND.BOX, 'background', 1, '::before'],
    [RENDER_KIND.BOX, 'pseudo-content', 1, '::before'],
    [RENDER_KIND.BOX, 'background', 1, '::after'],
    [RENDER_KIND.GLYPH, 'glyph', 1, '::after'],
    [RENDER_KIND.GLYPH, 'glyph', 1, '::after'],
  ]);
  const cardBg = plan.items[0];
  closeArray(cardBg.color, [10 / 255, 20 / 255, 30 / 255, 1]);
  const bulletBar = plan.items[1];
  assert.deepEqual(bulletBar.rect, [12, 22, 8, 8]);
  assert.deepEqual(bulletBar.color, [1, 0, 0, 1]);
  const bulletLabel = plan.items[2];
  assert.equal(bulletLabel.placeholder, true);
  assert.equal(bulletLabel.text, '\u2022');
  assert.deepEqual(bulletLabel.rect, [12, 22, 8, 8]);
  closeArray(bulletLabel.color, [200 / 255, 200 / 255, 200 / 255, 1]);
  assert.equal(bulletLabel.fontSize, 16);
  const bar = plan.items[3];
  assert.deepEqual(bar.rect, [40, 40, 60, 20]);
  assert.deepEqual(bar.color, [0, 0, 1, 1]);
  assert.deepEqual(bar.borderColor, [1, 1, 0, 1]);
  assert.equal(bar.borderWidth, 1);
  assert.deepEqual(bar.extra, [1, 0, 0, 0]);
  // M625: glyphs anchor at the content box (border 1px inset), so the ::after glyphs
  // sit at 41/71 instead of the border-box 40/70.
  for (const [index, rect] of [[4, [41, 41, 30, 20]], [5, [71, 41, 30, 20]]]) {
    const glyph = plan.items[index];
    assert.deepEqual(glyph.rect, rect);
    assert.deepEqual(glyph.color, [0, 1, 0, 1]);
    assert.equal(glyph.fontSize, 12);
    assert.equal(glyph.pseudo, '::after');
    assert.equal(glyph.textureRef, 4);
  }
  assert.deepEqual(plan.textRuns, [{
    text: 'LOCKED',
    rect: [41, 41, 60, 20],
    glyphCount: 2,
    source: 'air',
    instanceIndex: 4,
    nodeId: 1,
    pseudo: '::after',
  }]);
  assert.deepEqual(plan.boxes.map((b) => [b.itemIndex, b.role, b.pseudo || null]), [
    [0, 'background', null],
    [1, 'background', '::before'],
    [2, 'pseudo-content', '::before'],
    [3, 'background', '::after'],
  ]);
  assert.equal(plan.boxes[2].text, '\u2022');
  assert.equal(plan.items.some((i) => i.nodeId === 2), false, 'span::before content:none paints nothing');
});

test('real StyleResolver pseudo visibility inherits from hidden origins and numeric nodeId descriptors paint', () => {
  const card = el('div', { nodeId: 42 });
  const root = doc([card]);
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: 'div', declarations: { visibility: 'hidden', backgroundColor: 'rgb(0, 0, 0)' } },
    { selector: 'div::before', declarations: { visibility: 'visible', backgroundColor: 'rgb(255, 0, 0)' } },
    { selector: 'div::after', declarations: { backgroundColor: 'rgb(0, 0, 255)' } },
  ]);
  const vp = { width: 100, height: 100 };
  const res = resolver.resolveTree(root, { viewport: vp });
  const descriptors = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => resolver.resolvePseudo(node, pseudo, { viewport: vp }),
    layoutPseudoBox: () => ({ x: 0, y: 0, w: 10, h: 10 }),
  });
  assert.equal(descriptors.length, 2);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => res.styles.get(node) || null,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    layoutOf: () => ({ x: 0, y: 0, w: 50, h: 50 }),
    sideTables: res.sideTables,
    viewport: vp,
    pseudoElements: descriptors,
  });
  assert.deepEqual(plan.items.map((i) => [i.nodeId, i.pseudo, i.color]), [[42, '::before', [1, 0, 0, 1]]]);

  const bright = el('div', { nodeId: 7 });
  const numeric = buildRenderPlan({
    root: bright,
    styleOf: (node) => (node === bright ? { bgColor: [0.5, 0.5, 0.5, 1] } : null),
    layoutOf: () => ({ x: 0, y: 0, w: 20, h: 20 }),
    viewport: vp,
    pseudoElements: [{
      originNode: 7,
      pseudo: ':before',
      style: { bgColor: [0, 1, 0, 1] },
      layoutBox: { x: 1, y: 1, w: 2, h: 2 },
    }],
  });
  assert.deepEqual(numeric.items.map((i) => [i.nodeId, i.pseudo || null, i.rect]), [
    [7, null, [0, 0, 20, 20]],
    [7, '::before', [1, 1, 2, 2]],
  ]);
});

test('provider runs without glyphs fall back to placeholder; fully clipped runs emit neither', () => {
  const scene = singleCardScene({ cardRect: { x: 0, y: 0, w: 40, h: 20 } });
  const descriptor = {
    originNode: scene.card,
    pseudo: '::before',
    content: 'X',
    style: { color: [1, 1, 1, 1] },
    layoutBox: { x: 0, y: 0, w: 40, h: 20 },
  };
  const noGlyphProvider = (node, ctx) => ({
    runs: [{ text: node.textContent, rect: [ctx.rect.x, ctx.rect.y, 40, 20], glyphCount: 1 }],
  });
  const noGlyphPlan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: noGlyphProvider,
    viewport: DEFAULT_VP,
    pseudoElements: [descriptor],
  });
  assert.deepEqual(noGlyphPlan.items.map((i) => [i.kind, i.role, i.placeholder]), [[RENDER_KIND.BOX, 'pseudo-content', true]]);
  assert.equal(noGlyphPlan.items[0].text, 'X');

  const emptyProviderPlan = buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: () => [],
    viewport: DEFAULT_VP,
    pseudoElements: [descriptor],
  });
  assert.deepEqual(emptyProviderPlan.items.map((i) => [i.kind, i.role]), [[RENDER_KIND.BOX, 'pseudo-content']]);

  const clippedScene = singleCardScene({
    cardStyle: { overflowX: 'hidden', overflowY: 'hidden' },
    cardRect: { x: 0, y: 0, w: 20, h: 20 },
  });
  const clippedDescriptor = {
    originNode: clippedScene.card,
    pseudo: '::before',
    content: 'X',
    style: { color: [1, 1, 1, 1], bgColor: [1, 0, 0, 1] },
    layoutBox: { x: 100, y: 100, w: 10, h: 10 },
  };
  const clippedGlyphProvider = (node, ctx) => ({
    runs: [{
      text: node.textContent,
      rect: [ctx.rect.x, ctx.rect.y, 10, 10],
      glyphs: [{ rect: [ctx.rect.x, ctx.rect.y, 10, 10], uvs: [0, 0, 1, 1], textureRef: 1 }],
    }],
  });
  const clippedRuns = buildRenderPlan({
    root: clippedScene.card,
    styleOf: clippedScene.styleOf,
    layoutOf: clippedScene.layoutOf,
    textRunsProvider: clippedGlyphProvider,
    viewport: DEFAULT_VP,
    pseudoElements: [clippedDescriptor],
  });
  assert.equal(clippedRuns.items.length, 0);
  assert.equal(clippedRuns.textRuns.length, 0);
  const clippedPlaceholder = buildRenderPlan({
    root: clippedScene.card,
    styleOf: clippedScene.styleOf,
    layoutOf: clippedScene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [clippedDescriptor],
  });
  assert.equal(clippedPlaceholder.items.length, 0, 'off-clip placeholder boxes are suppressed');
});

test('input shapes (array, Set, Map, pseudo-keyed records, single descriptor, resolver fn, numeric nodeId) agree', () => {
  const child = el('div', { nodeId: 2 });
  const card = el('div', { nodeId: 1, children: [child] });
  const rects = new Map([
    [card, { x: 0, y: 0, w: 100, h: 60 }],
    [child, { x: 10, y: 10, w: 20, h: 20 }],
  ]);
  const styles = new Map([
    [card, { bgColor: [0.5, 0.5, 0.5, 1] }],
    [child, { bgColor: [1, 0, 0, 1] }],
  ]);
  const base = [
    { originNode: card, pseudo: '::before', style: { bgColor: [0, 0, 1, 1] }, layoutBox: { x: 1, y: 1, w: 4, h: 4 }, content: 'B', order: 0 },
    { originNode: card, pseudo: '::after', style: { bgColor: [1, 0, 1, 1] }, layoutBox: { x: 2, y: 2, w: 5, h: 5 }, content: 'A', order: 1 },
  ];
  const build = (pseudoElements) => buildRenderPlan({
    root: card,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: DEFAULT_VP,
    pseudoElements,
  });
  const baselineJson = JSON.stringify(build(base));
  const variantJson = (pseudoElements) => JSON.stringify(build(pseudoElements));
  assert.equal(variantJson(new Set(base)), baselineJson);
  assert.equal(variantJson(base[0]), JSON.stringify(build([base[0]])), 'single descriptor equals a one-element array');
  const byNode = new Map([[card, [
    { style: base[0].style, layoutBox: base[0].layoutBox, content: 'B', order: 0, pseudo: '::before' },
    { style: base[1].style, layoutBox: base[1].layoutBox, content: 'A', order: 1, pseudo: '::after' },
  ]]]);
  assert.equal(variantJson(byNode), baselineJson, 'Map keyed by origin node supplies originNode');
  const pseudoKeyedValue = {
    '::before': { style: base[0].style, layoutBox: base[0].layoutBox, content: 'B', order: 0 },
    '::after': { style: base[1].style, layoutBox: base[1].layoutBox, content: 'A', order: 1 },
  };
  assert.equal(variantJson(new Map([[card, pseudoKeyedValue]])), baselineJson, 'pseudo-keyed Map value supplies pseudo and origin');
  assert.equal(variantJson(new Map([[card.nodeId, pseudoKeyedValue]])), baselineJson, 'Map keyed by nodeId resolves against visited element ids');
  assert.equal(variantJson((node) => (node === card ? base.map((d) => ({ ...d, originNode: undefined })) : null)), baselineJson, 'resolver fn defaults originNode to the visited node');
  assert.equal(variantJson([
    { ...base[0], originNode: card.nodeId },
    { ...base[1], originNode: card.nodeId },
  ]), baselineJson, 'numeric originNode resolves against visited element ids');
  assert.equal(JSON.stringify(build(base)), baselineJson, 'rebuilding the same array is deterministic');
});

test('createDrawRenderPlan and packRenderPlan handle pseudo boxes and pseudo backdrop blur', () => {
  const child = el('div', { nodeId: 2 });
  const card = el('div', { nodeId: 1, children: [child] });
  const rects = new Map([
    [card, { x: 0, y: 0, w: 50, h: 50 }],
    [child, { x: 5, y: 5, w: 10, h: 10 }],
  ]);
  const styles = new Map([
    [card, { bgColor: [0.5, 0.5, 0.5, 1] }],
    [child, { bgColor: [1, 0, 0, 1] }],
  ]);
  const plan = buildRenderPlan({
    root: card,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: card,
      pseudo: '::after',
      style: { bgColor: [0, 0, 1, 0.5], backdropBlur: 2 },
      layoutBox: { x: 10, y: 10, w: 20, h: 20 },
    }],
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.pseudo || null]), [
    [RENDER_KIND.BOX, null],
    [RENDER_KIND.BOX, null],
    [RENDER_KIND.BACKDROP_BLUR, '::after'],
    [RENDER_KIND.BOX, '::after'],
  ]);
  const drawPlan = createDrawRenderPlan(plan);
  assert.notEqual(drawPlan, plan);
  assert.deepEqual(drawPlan.items.map((i) => [i.kind, i.pseudo || null]), [
    [RENDER_KIND.BOX, null],
    [RENDER_KIND.BOX, null],
    [RENDER_KIND.BOX, '::after'],
  ]);
  assert.equal(drawPlan.itemCount, 3);
  assert.deepEqual(drawPlan.boxes.map((b) => [b.itemIndex, b.pseudo || null]), [[0, null], [1, null], [2, '::after']]);
  assert.equal(drawPlan.backdropBlurs.length, 1);
  assert.equal(drawPlan.backdropBlurs[0].pseudo, '::after');
  // createDrawRenderPlan keeps the full-plan backdropBlurs mirror (like
  // filters) so its itemIndex addresses the owning full-plan items array.
  assert.equal(drawPlan.backdropBlurs, plan.backdropBlurs, 'draw view keeps the full-plan mirror reference');
  assert.equal(drawPlan.backdropBlurs[0].itemIndex, 2);
  assert.equal(plan.items[drawPlan.backdropBlurs[0].itemIndex].kind, RENDER_KIND.BACKDROP_BLUR, 'mirror itemIndex indexes the BACKDROP_BLUR item in its owning items array');
  assert.equal(plan.items[drawPlan.backdropBlurs[0].itemIndex].pseudo, '::after');
  const fullPacked = packRenderPlan(plan);
  assert.equal(fullPacked.instanceCount, 4);
  assert.equal(fullPacked.buffer.length, 4 * INSTANCE_STRIDE_FLOATS);
  assert.equal(fullPacked.buffer.every(Number.isFinite), true);
  const drawPacked = packRenderPlan(drawPlan);
  assert.equal(drawPacked.instanceCount, 3);
  assert.equal(drawPacked.buffer.length, 3 * INSTANCE_STRIDE_FLOATS);
  assert.equal(drawPacked.buffer.every(Number.isFinite), true);
});

test('P2-1: mixing object and numeric originNode for one origin paints both descriptors', () => {
  const { card, styleOf, layoutOf } = orderScene();
  const build = (pseudoElements) => buildRenderPlan({
    root: card, styleOf, layoutOf, viewport: DEFAULT_VP, pseudoElements,
  });
  const mixed = build([
    { originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(0, 0, 4, 4) },
    { originNode: card.nodeId, pseudo: '::after', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(1, 1, 4, 4) },
  ]);
  assert.deepEqual(
    mixed.items.filter((i) => i.pseudo).map((i) => i.pseudo),
    ['::before', '::after'],
  );
  const mixedMap = build(new Map([
    [card, [{ pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(0, 0, 4, 4) }]],
    [card.nodeId, [{ pseudo: '::after', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(1, 1, 4, 4) }]],
  ]));
  assert.deepEqual(
    mixedMap.items.filter((i) => i.pseudo).map((i) => i.pseudo),
    ['::before', '::after'],
  );
  const bothBefore = build([
    { originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(0, 0, 4, 4), order: 2, content: 'obj' },
    { originNode: card.nodeId, pseudo: '::before', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(1, 1, 4, 4), order: 1, content: 'num' },
  ]);
  assert.deepEqual(
    bothBefore.items.filter((i) => i.pseudo === '::before' && i.role === 'pseudo-content').map((i) => i.text),
    ['num', 'obj'],
    'cross-form descriptors sort by (order, input position)',
  );
});

test('P2-2: resolver descriptors with an explicit foreign originNode paint at that origin', () => {
  const { card, c1, styleOf, layoutOf } = orderScene();
  const base = { root: card, styleOf, layoutOf, viewport: DEFAULT_VP };
  const staticPlan = buildRenderPlan({
    ...base,
    pseudoElements: [{ originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] } }],
  });
  const resolverPlan = buildRenderPlan({
    ...base,
    pseudoElements: (node) => (node === card
      ? [{ originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] } }]
      : null),
  });
  assert.deepEqual(
    resolverPlan.items.filter((i) => i.pseudo).map((i) => [i.pseudo, i.nodeId]),
    staticPlan.items.filter((i) => i.pseudo).map((i) => [i.pseudo, i.nodeId]),
  );
  const descendantPlan = buildRenderPlan({
    ...base,
    pseudoElements: (node) => (node === card
      ? [{ originNode: c1.nodeId, pseudo: '::after', style: { bgColor: [0, 0, 1, 1] }, layoutBox: tinyBox(6, 6, 3, 3) }]
      : null),
  });
  const descendantPseudo = descendantPlan.items.filter((i) => i.pseudo);
  assert.equal(descendantPseudo.length, 1);
  assert.equal(descendantPseudo[0].nodeId, c1.nodeId);
  assert.equal(descendantPseudo[0].pseudo, '::after');
});

test('P2-3: pseudo-keyed records skip unknown pseudo keys individually', () => {
  const { card, styleOf, layoutOf } = orderScene();
  const base = { root: card, styleOf, layoutOf, viewport: DEFAULT_VP };
  const plan = buildRenderPlan({
    ...base,
    pseudoElements: new Map([[card, {
      '::placeholder': null,
      '::before': { style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(0, 0, 4, 4) },
      '::marker': { style: { bgColor: [0, 0, 1, 1] } },
      '::after': { style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(1, 1, 4, 4) },
    }]]),
  });
  assert.deepEqual(
    plan.items.filter((i) => i.pseudo).map((i) => i.pseudo),
    ['::before', '::after'],
  );
  const recordOnly = buildRenderPlan({
    ...base,
    pseudoElements: new Map([[card, { '::placeholder': { style: { bgColor: [1, 0, 0, 1] } } }]]),
  });
  assert.equal(recordOnly.items.some((i) => i.pseudo), false, 'a record with no ::before/::after key paints nothing');
});

test('P2-3: content preserves plain-text whitespace and detects mixed unresolvable functions', () => {
  const scene = singleCardScene();
  const planFor = (pseudo) => buildRenderPlan({
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
    pseudoElements: [{
      originNode: scene.card,
      pseudo: '::before',
      style: { color: [1, 1, 1, 1] },
      layoutBox: tinyBox(),
      ...pseudo,
    }],
  });
  const textOf = (pseudo) => {
    const items = planFor(pseudo).items;
    return items.length === 0 ? null : items[0].text;
  };
  assert.equal(textOf({ content: '• ' }), '• ', 'trailing space of resolved plain text is meaningful');
  assert.equal(textOf({ content: ' lead' }), ' lead');
  assert.equal(textOf({ content: '"Step " counter(step)' }), null, 'unresolvable function after a literal yields no text');
  assert.equal(textOf({ content: 'counter(step) ")"' }), null);
  assert.equal(textOf({ content: '"counter(step)"' }), 'counter(step)', 'function-looking text inside quotes stays literal');
  assert.equal(textOf({ content: '"a" "b"' }), 'ab', 'adjacent literal sequence still decodes');
});

test('runtime forwards deps.pseudoElements to the render plan and leaves absent behavior unchanged', () => {
  const run = (pseudoElements) => {
    const textNode = { nodeType: 3, nodeId: 20, textContent: '' };
    const card = { nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
    const boxes = new Map([
      [card, { x: 0, y: 0, width: 120, height: 60 }],
      [textNode, { x: 4, y: 4, width: 20, height: 16 }],
    ]);
    const styles = new Map([[card, { bgColor: [0.2, 0.2, 0.2, 1] }]]);
    const drawn = [];
    const deps = {
      renderPlanMode: 'js',
      root: card,
      styleResolver: { styleOf: (node) => styles.get(node) || null },
      layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
      renderer: {
        drawPlan: (input) => {
          drawn.push(input);
          return { drawCalls: 1 };
        },
      },
      viewport: { width: 160, height: 100 },
    };
    if (pseudoElements !== undefined) deps.pseudoElements = pseudoElements;
    const runtime = createAirRuntime(deps);
    runtime.init({ root: card });
    const result = runtime.renderFrame(16);
    return { result, drawn, card };
  };
  const plain = run(undefined);
  assert.equal(plain.result.rendered, true);
  assert.equal(plain.drawn.length, 1);
  assert.deepEqual(plain.drawn[0].items.map((i) => [i.kind, i.pseudo || null]), [[RENDER_KIND.BOX, null]]);
  const keyed = run(new Map([[1, {
    '::before': { style: { bgColor: [0, 1, 0, 1] }, layoutBox: { x: 2, y: 3, w: 8, h: 8 }, content: 'P' },
  }]]));
  assert.equal(keyed.result.rendered, true);
  assert.equal(keyed.drawn.length, 1);
  assert.deepEqual(keyed.drawn[0].items.map((i) => [i.kind, i.role, i.pseudo || null]), [
    [RENDER_KIND.BOX, 'background', null],
    [RENDER_KIND.BOX, 'background', '::before'],
    [RENDER_KIND.BOX, 'pseudo-content', '::before'],
  ]);
  assert.deepEqual(keyed.drawn[0].items[1].color, [0, 1, 0, 1]);
  assert.deepEqual(keyed.drawn[0].items[1].rect, [2, 3, 8, 8]);
  assert.equal(keyed.drawn[0].items[2].text, 'P');
});

test('P2-1: a shared resolver batch paints each descriptor once per origin and pseudo', () => {
  const c1 = el('div', { nodeId: 12 });
  const c2 = el('div', { nodeId: 13 });
  const card = el('div', { nodeId: 11, children: [c1, c2] });
  const root = el('div', { nodeId: 10, children: [card] });
  const nodes = [root, card, c1, c2];
  const rects = new Map(nodes.map((node, i) => [node, { x: i * 10, y: 0, w: 20, h: 20 }]));
  const styles = new Map(nodes.map((node) => [node, { bgColor: [0.2, 0.2, 0.2, 1] }]));
  const base = {
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: { width: 120, height: 60 },
  };
  const prepared = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => ({
      bgColor: pseudo === '::before' ? [1, 0, 0, 1] : [0, 0, 1, 1],
    }),
  });
  assert.equal(prepared.length, 8);
  const staticPlan = buildRenderPlan({ ...base, pseudoElements: prepared });
  let calls = 0;
  const resolverPlan = buildRenderPlan({
    ...base,
    pseudoElements: () => {
      calls += 1;
      return prepared;
    },
  });
  assert.equal(calls, 4, 'resolver is queried once per visited element');
  assert.equal(JSON.stringify(resolverPlan), JSON.stringify(staticPlan), 'shared batch returned on every visit equals the static batch');
  const pseudoItems = resolverPlan.items.filter((item) => item.pseudo);
  assert.equal(pseudoItems.length, 8, 'each of the eight descriptors paints once');
  const perKey = new Map();
  for (const item of pseudoItems) {
    const key = `${item.nodeId}:${item.pseudo}`;
    perKey.set(key, (perKey.get(key) || 0) + 1);
  }
  assert.equal(perKey.size, 8);
  for (const count of perKey.values()) assert.equal(count, 1);

  const clonedPlan = buildRenderPlan({
    ...base,
    pseudoElements: () => prepared.map((descriptor) => ({ ...descriptor })),
  });
  assert.equal(JSON.stringify(clonedPlan), JSON.stringify(staticPlan), 'fresh copies of the same batch on every visit also paint once per origin + pseudo');

  const preparedBefore = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => (pseudo === '::before' ? { bgColor: [1, 0, 0, 1] } : null),
  });
  const mixedPlan = buildRenderPlan({
    ...base,
    pseudoElements: (node) => (node === c1
      ? [...preparedBefore, { originNode: node, pseudo: '::after', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(3, 3, 4, 4) }]
      : preparedBefore),
  });
  const mixedItems = mixedPlan.items.filter((item) => item.pseudo);
  assert.equal(mixedItems.length, 5, 'shared batch plus a per-node extra paints once each');
  const c1After = mixedItems.filter((item) => item.nodeId === c1.nodeId && item.pseudo === '::after');
  assert.equal(c1After.length, 1);
  assert.deepEqual(c1After[0].color, [0, 1, 0, 1]);
});

test('P2-1: shared batch returned across a 200-element tree stays linear (one item per descriptor)', () => {
  const nodes = [];
  for (let i = 0; i < 200; i++) nodes.push(el('div', { nodeId: 1000 + i }));
  for (let i = 1; i < nodes.length; i++) append(nodes[i - 1], nodes[i]);
  const root = nodes[0];
  const rects = new Map(nodes.map((node, i) => [node, { x: i, y: 0, w: 8, h: 8 }]));
  const styles = new Map(nodes.map((node) => [node, { bgColor: [0.2, 0.2, 0.2, 1] }]));
  const prepared = preparePseudoElements(root, {
    getPseudoStyle: (node, pseudo) => (pseudo === '::before' ? { bgColor: [1, 0, 0, 1] } : null),
  });
  assert.equal(prepared.length, 200);
  let calls = 0;
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: { width: 300, height: 40 },
    pseudoElements: () => {
      calls += 1;
      return prepared;
    },
  });
  assert.equal(calls, 200);
  const pseudoItems = plan.items.filter((item) => item.pseudo);
  assert.equal(pseudoItems.length, 200, 'no quadratic duplicate registration across the tree');
  assert.equal(new Set(pseudoItems.map((item) => item.nodeId)).size, 200);
  assert.equal(new Set(pseudoItems.map((item) => item.pseudo)).size, 1);
});

test('P2-2: resolver descriptors for already-visited origins paint once at that origin in paint order', () => {
  const { card, c1, c2, styleOf, layoutOf } = orderScene();
  const base = { root: card, styleOf, layoutOf, viewport: DEFAULT_VP };
  const ancestorPlan = buildRenderPlan({
    ...base,
    pseudoElements: (node) => (node === c1
      ? [{ originNode: card, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(2, 3, 4, 5) }]
      : null),
  });
  const ancestorItems = ancestorPlan.items.filter((item) => item.pseudo);
  assert.equal(ancestorItems.length, 1, 'descriptor returned by a child for its ancestor paints once');
  assert.equal(ancestorItems[0].nodeId, card.nodeId);
  assert.equal(ancestorItems[0].pseudo, '::before');
  assert.deepEqual(ancestorItems[0].rect, [2, 3, 4, 5]);
  assert.deepEqual(ancestorItems[0].color, [1, 0, 0, 1]);
  const cardBoxIndex = ancestorPlan.items.findIndex((item) => item.nodeId === card.nodeId && item.role === 'background');
  const pseudoIndex = ancestorPlan.items.indexOf(ancestorItems[0]);
  const c1BoxIndex = ancestorPlan.items.findIndex((item) => item.nodeId === c1.nodeId && item.role === 'background');
  assert.ok(cardBoxIndex >= 0 && pseudoIndex > cardBoxIndex, 'ancestor ::before paints after the origin box');
  assert.ok(c1BoxIndex > pseudoIndex, 'ancestor ::before paints before the origin children');

  const siblingPlan = buildRenderPlan({
    ...base,
    pseudoElements: (node) => (node === c2
      ? [{ originNode: c1, pseudo: '::after', style: { bgColor: [0, 1, 0, 1] }, layoutBox: tinyBox(6, 6, 3, 3) }]
      : null),
  });
  const siblingItems = siblingPlan.items.filter((item) => item.pseudo);
  assert.equal(siblingItems.length, 1, 'descriptor returned by a later sibling paints once on the earlier sibling');
  assert.equal(siblingItems[0].nodeId, c1.nodeId);
  assert.equal(siblingItems[0].pseudo, '::after');

  const dedupeBuild = () => buildRenderPlan({
    ...base,
    pseudoElements: (node) => {
      if (node === card) {
        return [{ originNode: c1.nodeId, pseudo: '::before', style: { bgColor: [1, 0, 0, 1] }, layoutBox: tinyBox(0, 0, 4, 4) }];
      }
      if (node === c1) {
        return [{ pseudo: '::before', style: { bgColor: [0, 0, 1, 1] }, layoutBox: tinyBox(1, 1, 4, 4) }];
      }
      return null;
    },
  });
  const deduped = dedupeBuild();
  const dedupedItems = deduped.items.filter((item) => item.pseudo);
  assert.equal(dedupedItems.length, 1, 'own call returning the same origin + pseudo does not duplicate');
  assert.equal(dedupedItems[0].nodeId, c1.nodeId);
  assert.equal(dedupedItems[0].pseudo, '::before');
  assert.deepEqual(dedupedItems[0].color, [1, 0, 0, 1], 'first registration (ancestor batch) wins deterministically');
  assert.equal(JSON.stringify(dedupeBuild()), JSON.stringify(deduped), 'repeated builds reproduce identical output');
});


function countedPseudoBatch(nodes) {
  const counts = { originNode: 0, style: 0, content: 0, layoutBox: 0 };
  const counted = (prop, value) => ({
    enumerable: true,
    get() {
      counts[prop] += 1;
      return value;
    },
  });
  const prepared = [];
  for (const origin of nodes) {
    for (const pseudo of ['::before', '::after']) {
      const descriptor = { pseudo };
      Object.defineProperties(descriptor, {
        originNode: counted('originNode', origin),
        style: counted('style', { bgColor: [1, 0, 0, 1] }),
        content: counted('content', '"x"'),
        layoutBox: counted('layoutBox', { x: 0, y: 0, w: 4, h: 4 }),
      });
      prepared.push(descriptor);
    }
  }
  return { counts, prepared };
}

function bushyTree(nodeCount) {
  const nodes = [];
  for (let i = 0; i < nodeCount; i++) nodes.push(el('div', { nodeId: 5000 + i }));
  for (let i = 1; i < nodeCount; i++) append(nodes[Math.floor((i - 1) / 4)], nodes[i]);
  const rects = new Map(nodes.map((node, i) => [node, { x: (i % 25) * 8, y: Math.floor(i / 25) * 8, w: 6, h: 6 }]));
  const styles = new Map(nodes.map((node) => [node, { bgColor: [0.2, 0.2, 0.2, 1] }]));
  return {
    nodes,
    root: nodes[0],
    base: {
      root: nodes[0],
      styleOf: (node) => styles.get(node) || null,
      layoutOf: (node) => rects.get(node) || null,
      viewport: { width: 400, height: 400 },
    },
  };
}

function resetCounts(counts) {
  for (const key of Object.keys(counts)) counts[key] = 0;
}

test('P2-1: shared and nested shared batches do not re-walk or re-normalize descriptors per visit (deterministic accessor guard)', () => {
  const NODES = 80;
  const { nodes, base } = bushyTree(NODES);
  const { counts, prepared } = countedPseudoBatch(nodes);
  assert.equal(prepared.length, 2 * NODES);

  const staticPlan = buildRenderPlan({ ...base, pseudoElements: prepared });
  const staticCounts = { ...counts };
  assert.equal(staticPlan.items.filter((item) => item.pseudo).length, 2 * prepared.length, 'box + placeholder content per descriptor');

  const arms = [
    ['shared batch', (onCall) => () => { onCall(); return prepared; }],
    ['nested shared batch', (onCall) => () => { onCall(); return [prepared]; }],
  ];
  for (const [label, makeResolver] of arms) {
    resetCounts(counts);
    let calls = 0;
    const plan = buildRenderPlan({ ...base, pseudoElements: makeResolver(() => { calls += 1; }) });
    assert.equal(calls, NODES, `${label}: resolver is queried once per visited element`);
    assert.equal(JSON.stringify(plan), JSON.stringify(staticPlan), `${label}: plan is byte-identical to the static array`);
    assert.equal(counts.style, staticCounts.style, `${label}: style is normalized once per descriptor, not once per visit`);
    assert.equal(counts.content, staticCounts.content, `${label}: content is normalized once per descriptor, not once per visit`);
    assert.equal(counts.layoutBox, staticCounts.layoutBox, `${label}: layoutBox is normalized once per descriptor, not once per visit`);
    assert.ok(
      counts.originNode <= 8 * prepared.length,
      `${label}: later visits must not re-walk the batch (originNode reads ${counts.originNode} > ${8 * prepared.length})`,
    );
  }
});

test('P2-1: sliced and fresh-copy batches only normalize unseen descriptors across visits (deterministic accessor guard)', () => {
  const NODES = 24;
  const { nodes, base } = bushyTree(NODES);
  const { counts, prepared } = countedPseudoBatch(nodes);
  const staticPlan = buildRenderPlan({ ...base, pseudoElements: prepared });
  const staticCounts = { ...counts };
  const freshCopy = (descriptor) => Object.defineProperties({}, Object.getOwnPropertyDescriptors(descriptor));
  const arms = [
    ['sliced batch', () => prepared.slice()],
    ['fresh-copy batch', () => prepared.map(freshCopy)],
  ];
  for (const [label, wrap] of arms) {
    resetCounts(counts);
    let calls = 0;
    const plan = buildRenderPlan({
      ...base,
      pseudoElements: () => {
        calls += 1;
        return wrap();
      },
    });
    assert.equal(calls, NODES, `${label}: resolver is queried once per visited element`);
    assert.equal(JSON.stringify(plan), JSON.stringify(staticPlan), `${label}: plan is byte-identical to the static array`);
    assert.equal(counts.style, staticCounts.style, `${label}: duplicate descriptors are not re-normalized`);
    assert.equal(counts.content, staticCounts.content, `${label}: duplicate descriptors are not re-normalized`);
    assert.equal(counts.layoutBox, staticCounts.layoutBox, `${label}: duplicate descriptors are not re-normalized`);
  }
});

test('resolver pseudo-less shared arrays paint under every forced pseudo they are reached with (static parity)', () => {
  const scene = singleCardScene();
  const base = {
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
  };
  const pseudoStyle = { bgColor: [1, 0, 0, 1] };
  // Explicit origin, omitted pseudo: the descriptor reads the forced pseudo supplied by the enclosing
  // pseudo-keyed record (or null when walked bare), so no enclosing container may be identity-memoized.
  const shared = [{ originNode: scene.card, style: pseudoStyle }];
  const pseudoItems = (plan) => plan.items.filter((item) => item.pseudo).map((item) => `${item.pseudo}:${item.role}`);
  const assertParity = (label, resolverValue, staticValue) => {
    const resolverPlan = buildRenderPlan({ ...base, pseudoElements: resolverValue });
    const staticPlan = buildRenderPlan({ ...base, pseudoElements: staticValue });
    assert.equal(JSON.stringify(resolverPlan), JSON.stringify(staticPlan), `${label}: resolver plan matches static input`);
    return resolverPlan;
  };

  const bothKeys = assertParity(
    'shared array under both pseudo keys',
    () => ({ '::before': shared, '::after': shared }),
    { '::before': shared, '::after': shared },
  );
  assert.deepEqual(pseudoItems(bothKeys), ['::before:background', '::after:background'], 'shared array paints both pseudos');

  const bareThenKeyed = assertParity(
    'shared array walked bare then under ::after',
    () => [shared, { '::after': shared }],
    [shared, { '::after': shared }],
  );
  assert.deepEqual(pseudoItems(bareThenKeyed), ['::after:background'], 'bare walk drops the descriptor, the keyed walk still paints ::after');

  const rootRecord = { '::before': shared };
  const child = el('div', { nodeId: 2 });
  append(scene.card, child);
  const crossVisit = assertParity(
    'shared array across root and child visits',
    (node) => (node === scene.card ? rootRecord : (node === child ? { '::after': shared } : null)),
    [rootRecord, { '::after': shared }],
  );
  assert.deepEqual(pseudoItems(crossVisit), ['::before:background', '::after:background'], 'cross-visit reuse paints both pseudos');

  const bareThenKeyedVisits = assertParity(
    'shared array bare at the root then keyed at a child',
    (node) => (node === scene.card ? shared : (node === child ? { '::after': shared } : null)),
    [shared, { '::after': shared }],
  );
  assert.deepEqual(pseudoItems(bareThenKeyedVisits), ['::after:background'], 'later keyed visit still paints ::after');
});

test('resolver pseudo-less shared Maps paint under every forced pseudo they are reached with (static parity)', () => {
  const scene = singleCardScene();
  const base = {
    root: scene.card,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    viewport: DEFAULT_VP,
  };
  const pseudoStyle = { bgColor: [1, 0, 0, 1] };
  // Descriptor omits originNode (supplied by the Map key) and pseudo (supplied by the enclosing
  // pseudo key, or null when walked bare). The Map supplies its own fallback origin per entry, but
  // the forced pseudo still comes from outside, so no such Map may be identity-memoized.
  const inner = { style: pseudoStyle };
  const pseudoItems = (plan) => plan.items.filter((item) => item.pseudo).map((item) => `${item.pseudo}:${item.role}`);
  const assertParity = (label, resolverValue, staticValue) => {
    const resolverPlan = buildRenderPlan({ ...base, pseudoElements: resolverValue });
    const staticPlan = buildRenderPlan({ ...base, pseudoElements: staticValue });
    assert.equal(JSON.stringify(resolverPlan), JSON.stringify(staticPlan), `${label}: resolver plan matches static input`);
    return resolverPlan;
  };

  for (const keyMode of ['numeric', 'object']) {
    const shared = new Map([[keyMode === 'numeric' ? scene.card.nodeId : scene.card, inner]]);

    const bothKeys = assertParity(
      `shared ${keyMode}-keyed Map under both pseudo keys`,
      () => ({ '::before': shared, '::after': shared }),
      { '::before': shared, '::after': shared },
    );
    assert.deepEqual(pseudoItems(bothKeys), ['::before:background', '::after:background'], `shared ${keyMode}-keyed Map paints both pseudos`);

    const bareThenKeyed = assertParity(
      `shared ${keyMode}-keyed Map walked bare then under ::after`,
      () => [shared, { '::after': shared }],
      [shared, { '::after': shared }],
    );
    assert.deepEqual(pseudoItems(bareThenKeyed), ['::after:background'], `bare walk drops the descriptor, the keyed walk still paints ::after (${keyMode}-keyed Map)`);
  }
});

test('P2-1: a shared container reached from different fallback contexts paints at each context origin', () => {
  const c1 = el('div', { nodeId: 2 });
  const c2 = el('div', { nodeId: 3 });
  const card = el('div', { nodeId: 1, children: [c1, c2] });
  const nodes = [card, c1, c2];
  const rects = new Map(nodes.map((node, i) => [node, { x: i * 20, y: 0, w: 12, h: 12 }]));
  const styles = new Map(nodes.map((node) => [node, { bgColor: [0.2, 0.2, 0.2, 1] }]));
  const base = {
    root: card,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: { width: 200, height: 80 },
  };
  const pseudoStyle = { bgColor: [1, 0, 0, 1] };
  const sharedOriginless = [{ pseudo: '::before', style: pseudoStyle, content: '"a"' }];
  const expected = (origins) => JSON.stringify(buildRenderPlan({
    ...base,
    pseudoElements: origins.map((origin) => ({ originNode: origin, pseudo: '::before', style: pseudoStyle, content: '"a"' })),
  }));

  const keyedMap = new Map([[card, sharedOriginless], [c1, sharedOriginless]]);
  const keyedPlan = buildRenderPlan({ ...base, pseudoElements: () => keyedMap });
  assert.equal(JSON.stringify(keyedPlan), expected([card, c1]), 'shared array under two Map-key origins paints at both');
  assert.equal(keyedPlan.items.filter((item) => item.pseudo).length, 4, 'two origins x (box + placeholder content)');

  const mixedPlan = buildRenderPlan({
    ...base,
    pseudoElements: (node) => (node === card ? keyedMap : sharedOriginless),
  });
  assert.equal(JSON.stringify(mixedPlan), expected([card, c1, c2]), 'bare visits fall back to their own element while keyed visits keep the Map origin');
  assert.equal(mixedPlan.items.filter((item) => item.pseudo).length, 6);
});
