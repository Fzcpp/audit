import test from 'node:test';
import assert from 'node:assert/strict';

import { parseHtml, parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import {
  collectNodeRefs,
  collectElementRefs,
  indexNodesById,
  findNodeById,
  treeStats,
  countNodes,
  treeDepth,
  treeFingerprint,
} from '../../src/reconcile/snapshot.mjs';

const SAMPLE = '<div class="a b" data-x="1" style="color:red;--v:2"><span class="c">hi</span><br><p>bye</p></div>';

test('treeStats counts nodes/elements/texts/depth/maxChildren and wrappers agree', () => {
  const root = parseHtml(SAMPLE);
  const stats = treeStats(root);
  assert.deepEqual(stats, { nodes: 6, elements: 4, texts: 2, depth: 3, maxChildren: 3 });
  assert.equal(countNodes(root), 6);
  assert.equal(treeDepth(root), 3);

  const empty = parseHtml('');
  assert.deepEqual(treeStats(empty), { nodes: 0, elements: 0, texts: 0, depth: 0, maxChildren: 0 });
  assert.equal(countNodes(empty), 0);
  assert.equal(treeDepth(empty), 0);
  assert.deepEqual(treeStats(null), { nodes: 0, elements: 0, texts: 0, depth: 0, maxChildren: 0 });
});

test('collectNodeRefs/collectElementRefs return deterministic pre-order node references', () => {
  const root = parseHtml(SAMPLE);
  const all = collectNodeRefs(root);
  assert.equal(all.length, 6);
  assert.deepEqual(all.map((n) => (n.type === 'text' ? '#text' : n.tag)), ['div', 'span', '#text', 'br', 'p', '#text']);
  assert.equal(new Set(all).size, 6);

  const elements = collectNodeRefs(root, { elementsOnly: true });
  assert.deepEqual(elements.map((n) => n.tag), ['div', 'span', 'br', 'p']);
  assert.deepEqual(collectElementRefs(root).map((n) => n.id), elements.map((n) => n.id));

  const texts = collectNodeRefs(root, { textsOnly: true });
  assert.deepEqual(texts.map((n) => n.text), ['hi', 'bye']);

  const shallow = collectNodeRefs(root, { maxDepth: 2 });
  assert.deepEqual(shallow.map((n) => (n.type === 'text' ? '#text' : n.tag)), ['div', 'span', 'br', 'p']);
  assert.equal(collectNodeRefs(root, { maxDepth: 0 }).length, 0);

  const div = all[0];
  assert.equal(elements[0], div, 'refs are the actual node objects, not copies');
  assert.deepEqual(collectNodeRefs(null), []);
});

test('indexNodesById/findNodeById resolve old node references by stable id', () => {
  const root = parseHtml(SAMPLE);
  const byId = indexNodesById(root);
  assert.equal(byId.size, 6);
  assert.equal(byId.has('root'), false);
  const span = collectElementRefs(root)[1];
  assert.equal(byId.get(span.id), span);
  assert.equal(findNodeById(root, span.id), span);
  assert.equal(findNodeById(root, 'nope'), null);
  assert.equal(findNodeById(root, 'root'), null);
  const withRoot = indexNodesById(root, { includeRoot: true });
  assert.equal(withRoot.size, 7);
  assert.equal(withRoot.get('root'), root);

  const tpl = parseTemplate({ key: 't', html: '<div class="box"><span class="v">${value}</span></div>' });
  const r0 = planReconcile(null, tpl, { value: 'a' });
  const r1 = planReconcile(r0.tree, tpl, { value: 'b' });
  const oldSpan = findNodeById(r0.tree, collectElementRefs(r0.tree)[1].id);
  assert.equal(oldSpan.children[0].text, 'a');
  const newSpan = findNodeById(r1.tree, oldSpan.id);
  assert.equal(newSpan.id, oldSpan.id, 'same id after reuse');
  assert.equal(newSpan.children[0].text, 'b');
});

test('treeFingerprint is order-independent for attrs/classes and deterministic', () => {
  const a = parseHtml('<div class="a b" data-x="1" title="t" style="color:red;--v:2"><span class="c">hi</span></div>');
  const b = parseHtml('<div style="--v:2;color:red" title="t" data-x="1" class="b a"><span class="c">hi</span></div>');
  const fa = treeFingerprint(a);
  assert.match(fa, /^fp_[0-9a-f]{32}$/);
  assert.equal(fa, treeFingerprint(a), 'deterministic');
  assert.equal(fa, treeFingerprint(b));
  assert.equal(treeFingerprint(parseHtml('')), treeFingerprint(parseHtml('')));
  assert.notEqual(fa, treeFingerprint(parseHtml('<div class="a b" data-x="2" title="t" style="color:red;--v:2"><span class="c">hi</span></div>')));
  assert.notEqual(fa, treeFingerprint(parseHtml('<div class="a b" data-x="1" title="t" style="color:blue;--v:2"><span class="c">hi</span></div>')));
  assert.notEqual(fa, treeFingerprint(parseHtml('<div class="a b c" data-x="1" title="t" style="color:red;--v:2"><span class="c">hi</span></div>')));
  assert.notEqual(fa, treeFingerprint(parseHtml('<div class="a b" data-x="1" title="t" style="color:red;--v:2"><span class="c">hi</span><span></span></div>')));
  assert.notEqual(fa, treeFingerprint(parseHtml('<div class="a b" data-x="1" title="t" style="color:red;--v:2"><span class="c">hi</span></div><p></p>')));
  assert.notEqual(fa, treeFingerprint(parseHtml('<div class="a b" data-x="1" title="t" style="color:red;--v:2"><span class="d">hi</span></div>')));
});

test('treeFingerprint slot projection, text toggles and filters ignore selected dynamic values', () => {
  const html1 = '<div class="card rarity-common" data-id="c1"><span class="name">骑士</span><b class="cost">3</b></div>';
  const html2 = '<div class="card rarity-common" data-id="c1"><span class="name">巨人</span><b class="cost">5</b></div>';
  const t1 = parseHtml(html1);
  const t2 = parseHtml(html2);
  const f1 = treeFingerprint(t1);
  assert.notEqual(f1, treeFingerprint(t2), 'dynamic text changes default fingerprint');

  assert.equal(
    treeFingerprint(t1, { projectText: () => '' }),
    treeFingerprint(t2, { projectText: () => '' }),
    'projecting text to a constant ignores dynamic text',
  );
  assert.equal(
    treeFingerprint(t1, { includeText: false }),
    treeFingerprint(t2, { includeText: false }),
  );

  const normalize = (text) => text.replace(/[0-9]+/g, '#').replace(/[^#]+/g, 'x');
  const n1 = treeFingerprint(t1, { projectText: normalize });
  const n2 = treeFingerprint(t2, { projectText: normalize });
  assert.equal(n1, n2, 'normalized slot projection collapses different card text');

  // Attr/class/style filters
  const attrA = parseHtml('<div data-dynamic="1" data-static="s"></div>');
  const attrB = parseHtml('<div data-dynamic="2" data-static="s"></div>');
  assert.notEqual(treeFingerprint(attrA), treeFingerprint(attrB));
  assert.equal(
    treeFingerprint(attrA, { attrFilter: (name) => name === 'data-static' }),
    treeFingerprint(attrB, { attrFilter: (name) => name === 'data-static' }),
  );
  assert.equal(
    treeFingerprint(attrA, { includeAttrs: false }),
    treeFingerprint(attrB, { includeAttrs: false }),
  );

  const clsA = parseHtml('<div class="base active"></div>');
  const clsB = parseHtml('<div class="base"></div>');
  assert.notEqual(treeFingerprint(clsA), treeFingerprint(clsB));
  assert.equal(
    treeFingerprint(clsA, { classFilter: (name) => name !== 'active' }),
    treeFingerprint(clsB, { classFilter: (name) => name !== 'active' }),
  );
  assert.equal(
    treeFingerprint(clsA, { includeClasses: false }),
    treeFingerprint(clsB, { includeClasses: false }),
  );

  const stA = parseHtml('<div style="--p:10%;color:red"></div>');
  const stB = parseHtml('<div style="--p:20%;color:red"></div>');
  assert.notEqual(treeFingerprint(stA), treeFingerprint(stB));
  assert.equal(
    treeFingerprint(stA, { styleFilter: (name) => name !== '--p' }),
    treeFingerprint(stB, { styleFilter: (name) => name !== '--p' }),
  );
  assert.equal(
    treeFingerprint(stA, { includeStyle: false }),
    treeFingerprint(stB, { includeStyle: false }),
  );
});

test('treeFingerprint supports nodeProject, includeKey and reconcile result trees', () => {
  const tpl = parseTemplate({ key: 'v', html: '<div class="box"><span class="v">${value}</span></div>' });
  const r0 = planReconcile(null, tpl, { value: '旧' });
  const r1 = planReconcile(r0.tree, tpl, { value: '新' });
  const f0 = treeFingerprint(r0.tree);
  const f1 = treeFingerprint(r1.tree);
  assert.notEqual(f0, f1);
  assert.equal(
    treeFingerprint(r0.tree, { projectText: () => 'slot' }),
    treeFingerprint(r1.tree, { projectText: () => 'slot' }),
  );
  assert.equal(treeFingerprint(r0.tree, { includeText: false }), treeFingerprint(r1.tree, { includeText: false }));

  const plain = parseHtml('<div></div>');
  assert.equal(treeFingerprint(plain), treeFingerprint(plain, { nodeProject: () => null }));
  assert.notEqual(treeFingerprint(plain), treeFingerprint(plain, { nodeProject: () => 'salt' }));

  const node = (key) => ({
    type: 'root',
    children: [{ type: 'element', id: 'n1', tag: 'div', attrs: {}, classes: [], style: {}, children: [], key }],
  });
  assert.equal(treeFingerprint(node('k1')), treeFingerprint(node('k2')));
  assert.notEqual(treeFingerprint(node('k1'), { includeKey: true }), treeFingerprint(node('k2'), { includeKey: true }));
});
