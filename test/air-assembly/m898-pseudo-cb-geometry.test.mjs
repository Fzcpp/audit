import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { adaptPseudoContentForLayout, adaptPseudoContentForPaint } from '../../src/air-assembly/pseudo-elements.mjs';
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
  if (opts.id !== undefined) node.id = opts.id;
  for (const child of opts.children || []) append(node, child);
  return node;
}
function append(parent, child) {
  if (child.parentNode) {
    const idx = child.parentNode.childNodes.indexOf(child);
    if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
  }
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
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
  for (const c of children || []) append(root, c);
  return root;
}

const VP = { width: 1280, height: 800 };

function buildTree() {
  const r = createKernelTestHarness([
    { selector: '.panel', declarations: { position: 'relative', width: '530px', overflow: 'hidden', padding: '20px' } },
    { selector: '.panel::before', declarations: { content: '""', position: 'absolute', top: '0', left: '0', width: '45%', height: '2px' } },
    { selector: '.result-score', declarations: { position: 'relative', width: '474px' } },
    { selector: '.record-badge', declarations: { position: 'absolute', top: '18px', left: 'calc(50% + 52px)', width: '60px', height: '20px' } },
    { selector: '.mode-card', declarations: { position: 'relative', width: '200px', height: '60px' } },
    { selector: '.mode-card::before', declarations: { content: '""', position: 'absolute', inset: '0' } },
    { selector: '.score-list', declarations: { 'counter-reset': 'rank' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank', height: '20px' } },
    { selector: '.score-list li::before', declarations: { content: 'counter(rank)', display: 'inline-block', width: '24px', height: '24px' } },
  ]);
  const badge = el('em', { className: 'record-badge' });
  const rs = el('div', { className: 'result-score', children: [badge] });
  const card = el('button', { className: 'mode-card' });
  const lis = [el('li'), el('li'), el('li')];
  const ul = el('ul', { className: 'score-list', children: lis });
  const panel = el('div', { className: 'panel', children: [card, rs, ul] });
  r.resolveTree(doc([panel]), { viewport: VP });
  const hooks = {
    getPseudoStyle: (n, p) => r.resolvePseudo(n, p, { viewport: VP }),
    getPseudoContent: (n, p) => {
      const info = r.getPseudoContent(n, p, { viewport: VP });
      if (!info) return undefined;
      if (info.kind === 'string' && /\bcounter/.test(info.raw || '')) return `"${info.text}"`;
      return info.raw;
    },
  };
  const engine = createLayoutEngine(hooks);
  const lt = engine.layoutTree(panel, {
    viewport: VP,
    styleOf: (n) => r.resolveNode(n, { viewport: VP }),
    getStyleRecord: (n) => r.resolveNode(n, { viewport: VP }),
    getStyleRecordV2: (n, p) => r.getStyleRecordV2(n, p),
    getStyleRecordV2SideTables: () => r.getStyleRecordV2SideTables(),
    ...hooks,
  });
  return { r, lt, panel, card, rs, badge, lis, ul };
}

function rect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

test('M898: .panel::before accent bar anchors to the panel padding box (45% of panel, not viewport)', () => {
  const { lt, panel } = buildTree();
  const panelBox = lt.nodes.get(panel);
  const before = lt.pseudos.get(panel)?.get('::before');
  assert.ok(before, 'panel ::before box exists');
  assert.equal(before.x, panelBox.x);
  assert.equal(before.y, panelBox.y);
  assert.equal(before.w, panelBox.w * 0.45);
  assert.equal(before.h, 2);
});

test('M898: #record-badge left:calc(50% + 52px) resolves against .result-score, not the viewport', () => {
  const { lt, rs, badge } = buildTree();
  const rsBox = lt.nodes.get(rs);
  const badgeBox = lt.nodes.get(badge);
  assert.ok(badgeBox, 'badge box exists');
  assert.equal(badgeBox.x, rsBox.x + rsBox.w / 2 + 52);
  assert.equal(badgeBox.y, rsBox.y + 18);
  assert.deepEqual([badgeBox.w, badgeBox.h], [60, 20]);
});

test('M898: .mode-card::before inset:0 covers the card padding box inside UA button border', () => {
  const { lt, card } = buildTree();
  const cardBox = lt.nodes.get(card);
  const before = lt.pseudos.get(card)?.get('::before');
  // <button> UA stylesheet has 2px border; absolute containing block is the
  // padding box (inside border per CSS 2.1 §10.1), matching Chrome DOM.
  assert.deepEqual(rect(before), [cardBox.x + 2, cardBox.y + 2, cardBox.w - 4, cardBox.h - 4]);
});

test('M898: counter(rank) pseudo boxes carry the rank digits end to end', () => {
  const { r, lt, lis } = buildTree();
  lis.forEach((li, i) => {
    const info = r.getPseudoContent(li, '::before', { viewport: VP });
    assert.equal(info.text, String(i + 1));
    const box = lt.pseudos.get(li)?.get('::before');
    assert.ok(box, `li ${i} ::before box exists`);
    assert.deepEqual([box.w, box.h], [24, 24]);
    assert.equal(box.lines.length, 1);
  });
});

test('M898: assembly adapters pass resolved counter text through (unsupported attr stays empty)', () => {
  const counterInfo = { kind: 'string', raw: 'counter(rank)', text: '1', unsupported: [] };
  assert.equal(adaptPseudoContentForLayout(counterInfo), '"1"');
  assert.equal(adaptPseudoContentForPaint(counterInfo), '1');
  const attrInfo = { kind: 'unsupported', raw: 'attr(data-x)', text: '', unsupported: ['attr'] };
  assert.equal(adaptPseudoContentForLayout(attrInfo), '');
  assert.equal(adaptPseudoContentForPaint(attrInfo), '');
});
