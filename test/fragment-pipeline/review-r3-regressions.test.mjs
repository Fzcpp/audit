import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline, collectLiveDomSlots } from '../../src/fragment-pipeline/pipeline.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';
import { createTestDom, assertDomMatchesHtml, createWeakMapAttrAdapter, assertWeakDomMatchesHtml } from './helpers.mjs';

function collectLiveKeyedNodes(rootNode) {
  const out = [];
  const walk = (n) => {
    if (n && n.nodeType === 1) {
      out.push(n);
      for (const c of (n._children || [])) walk(c);
    }
  };
  walk(rootNode);
  return out;
}

function keyOfNode(n) {
  if (!n || !n.attrs) return null;
  if (n.attrs['data-key'] !== undefined) return String(n.attrs['data-key']);
  if (n.attrs.id !== undefined) return String(n.attrs.id);
  return null;
}

function isStillInLiveTree(rootNode, target) {
  let cur = target;
  let guard = 0;
  while (cur && guard++ < 1000) {
    if (cur === rootNode) return true;
    const parent = cur.parentNode || cur.parentElement;
    if (!parent || !(parent._children || []).includes(cur)) return false;
    cur = parent;
  }
  return false;
}

function assertNeverRenamedInLiveTree(rootNode, beforeNodes) {
  for (const node of beforeNodes) {
    const originalKey = keyOfNode(node);
    if (isStillInLiveTree(rootNode, node)) {
      assert.equal(keyOfNode(node), originalKey, `node originally key='${originalKey}' was renamed to '${keyOfNode(node)}' while still in live DOM!`);
    }
  }
}

function assertRouteIdentityContract(dom, dec, statsBefore, statsAfter, rootNode, html, label) {
  assertDomMatchesHtmlForHtml(dom, rootNode, html, label);
  if (dec.route === 'keyed-reconcile') {
    assert.equal(statsAfter.keyedReconcileCount, statsBefore.keyedReconcileCount + 1, `${label}: keyedReconcileCount incremented`);
    assert.equal(statsAfter.innerHtmlFullWrites, statsBefore.innerHtmlFullWrites, `${label}: keyed reconcile did 0 innerHTML full writes`);
  } else {
    assert.equal(dec.route, 'l3', `${label}: non-keyed route must be honest 'l3', got '${dec.route}'`);
    assert.equal(statsAfter.l3FallbackCount, statsBefore.l3FallbackCount + 1, `${label}: l3FallbackCount incremented`);
    assert.equal(statsAfter.innerHtmlFullWrites, statsBefore.innerHtmlFullWrites + 1, `${label}: innerHtmlFullWrites incremented on L3`);
    assert.equal(statsAfter.keyedReconcileCount, statsBefore.keyedReconcileCount, `${label}: keyedReconcileCount NOT incremented on L3`);
  }
}

function assertDomMatchesHtmlForHtml(dom, rootNode, html, label) {
  // Compare canonical snapshot against parseHtml(html) with canonical VNodes (no `id`/`key` fields).
  const snap = dom.snapshot(rootNode);
  const norm = (n) => n.type === 'text'
    ? { type: 'text', text: n.text }
    : { type: 'element', tag: n.tag, attrs: n.attrs, classes: n.classes, style: n.style, children: (n.children || []).map(norm) };
  assert.deepEqual(
    { type: 'root', tag: '#root', children: (snap.children || []).map(norm) },
    { type: 'root', tag: '#root', children: (parseHtml(html).children || []).map(norm) },
    label,
  );
}

const MAIN_CASES = [
  [
    'R3 original multiline indented <ul> [a,b] -> [b,c]',
    '<ul>\n  <li data-key="a">A</li>\n  <li data-key="b">B</li>\n</ul>',
    '<ul>\n  <li data-key="b">B</li>\n  <li data-key="c">C</li>\n</ul>',
  ],
  [
    'R3 multiline indented <ul> rotation [a,b,c] -> [b,c,a]',
    '<ul>\n  <li data-key="a">A</li>\n  <li data-key="b">B</li>\n  <li data-key="c">C</li>\n</ul>',
    '<ul>\n  <li data-key="b">B</li>\n  <li data-key="c">C</li>\n  <li data-key="a">A</li>\n</ul>',
  ],
  [
    'R3 variant 1: text sibling before <ul>',
    'items:<ul><li data-key="a">A</li><li data-key="b">B</li></ul>',
    'items:<ul><li data-key="b">B</li><li data-key="c">C</li></ul>',
  ],
  [
    'R3 variant 2: <div class="wrap"><header>H</header><ul>...</ul></div>',
    '<div class="wrap"><header>H</header><ul><li data-key="a">A</li><li data-key="b">B</li></ul></div>',
    '<div class="wrap"><header>H</header><ul><li data-key="b">B</li><li data-key="c">C</li></ul></div>',
  ],
  [
    'R3 variant 3: two parallel <ul> lists modifying only the second',
    '<div><ul><li data-key="u1a">A</li><li data-key="u1b">B</li></ul><ul><li data-key="a">A</li><li data-key="b">B</li></ul></div>',
    '<div><ul><li data-key="u1a">A</li><li data-key="u1b">B</li></ul><ul><li data-key="b">B</li><li data-key="c">C</li></ul></div>',
  ],
  [
    'R3 variant 4: outer li data-key="row1" with inner <span data-key> swap',
    '<ul><li data-key="row1"><span data-key="x">X</span><span data-key="y">Y</span></li><li data-key="row2">R2</li></ul>',
    '<ul><li data-key="row1"><span data-key="y">Y</span><span data-key="x">X</span></li><li data-key="row2">R2</li></ul>',
  ],
];

for (const [label, h0, h1] of MAIN_CASES) {
  test(`${label} never rewrites keys on surviving nodes (real keyed or honest L3)`, () => {
    const dom = createTestDom();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom }); // DEFAULT options, no experimental flags!
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: h0 });

    const beforeNodes = collectLiveKeyedNodes(root);
    const keyToOriginalNode = new Map();
    for (const n of beforeNodes) {
      const k = keyOfNode(n);
      if (k !== null && !keyToOriginalNode.has(k)) keyToOriginalNode.set(k, n);
    }
    beforeNodes.forEach((n) => {
      const k = keyOfNode(n);
      n.onclick = `handler-${k}`;
      n._listeners = { click: `listener-${k}` };
    });

    const beforeStats = pipe.getHostStats('h');
    const dec = pipe.writeHtml('h', h1);
    const afterStats = pipe.getHostStats('h');

    assertRouteIdentityContract(dom, dec, beforeStats, afterStats, root, h1, label);
    assertNeverRenamedInLiveTree(root, beforeNodes);

    // Verify every surviving key's node in the DOM has the right handler (never handler-A on key b):
    const afterNodes = collectLiveKeyedNodes(root);
    for (const n of afterNodes) {
      const k = keyOfNode(n);
      if (n.onclick) assert.equal(n.onclick, `handler-${k}`, `node with key '${k}' must carry its own handler`);
    }

    assertSurvivingKeyReferencesOnKeyed(root, dec, keyToOriginalNode, label);
  });
}

function assertSurvivingKeyReferencesOnKeyed(root, dec, keyToOriginalNode, label) {
  // Verify every surviving key's node in the DOM carries its own handler:
  for (const n of collectLiveKeyedNodes(root)) {
    const k = keyOfNode(n);
    if (n.onclick && keyToOriginalNode.has(k)) {
      assert.equal(n.onclick, `handler-${k}`, `${label}: node at key '${k}' must carry that key's handler, got ${n.onclick}`);
    }
  }
  if (dec.route === 'keyed-reconcile') {
    const afterKeyedNodes = collectLiveKeyedNodes(root);
    for (const [k, origNode] of keyToOriginalNode.entries()) {
      const foundAtKey = afterKeyedNodes.find((n) => keyOfNode(n) === k);
      // Only keys still present in the final DOM must survive with the exact same node reference:
      if (!foundAtKey) continue;
      assert.ok(isStillInLiveTree(root, origNode), `surviving key '${k}' original node must remain attached on keyed-reconcile`);
      assert.equal(keyOfNode(origNode), k, `surviving key '${k}' node must not change its own key`);
      assert.equal(foundAtKey, origNode, `DOM node at key '${k}' must === original node reference on keyed-reconcile`);
    }
  }
}

test('R3: executing all 6 cases with allowBridgeKeyedAdaptation: true also never rewrites keys in place or replaces surviving refs on keyed-reconcile', () => {
  for (const [label, h0, h1] of MAIN_CASES) {
    const dom = createTestDom();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: true });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: h0 });
    const beforeNodes = collectLiveKeyedNodes(root);
    const keyToOriginalNode = new Map();
    for (const n of beforeNodes) {
      const k = keyOfNode(n);
      n.onclick = k !== null ? `handler-${k}` : null;
      n._listeners = k !== null ? { click: `listener-${k}` } : null;
      if (k !== null && !keyToOriginalNode.has(k)) keyToOriginalNode.set(k, n);
    }
    const beforeStats = pipe.getHostStats('h');
    const dec = pipe.writeHtml('h', h1);
    const afterStats = pipe.getHostStats('h');
    assertRouteIdentityContract(dom, dec, beforeStats, afterStats, root, h1, `bridgeAdapt=true ${label}`);
    assertNeverRenamedInLiveTree(root, beforeNodes);
    assertSurvivingKeyReferencesOnKeyed(root, dec, keyToOriginalNode, `bridgeAdapt=true ${label}`);
  }
});

test('R3: multiline indented <ul> with real M24 fragment knownTemplates also never rewrites keys in patch-slots', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const knownTemplates = ['<li class="row" data-key="${id}"><span>${t}</span></li>'];
  const h0 = '<ul class="list">\n  <li class="row" data-key="a"><span>A</span></li>\n  <li class="row" data-key="b"><span>B</span></li>\n</ul>';
  const h1 = '<ul class="list">\n  <li class="row" data-key="b"><span>B</span></li>\n  <li class="row" data-key="c"><span>C</span></li>\n</ul>';
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: h0, knownTemplates });
  const beforeNodes = collectLiveKeyedNodes(root);
  const beforeStats = pipe.getHostStats('h');
  const dec = pipe.writeHtml('h', h1);
  const afterStats = pipe.getHostStats('h');
  assertRouteIdentityContract(dom, dec, beforeStats, afterStats, root, h1, 'knownTemplates multiline');
  assertNeverRenamedInLiveTree(root, beforeNodes);
  const keyToOriginalNode = new Map();
  for (const n of beforeNodes) {
    const k = keyOfNode(n);
    if (k !== null && !keyToOriginalNode.has(k)) keyToOriginalNode.set(k, n);
  }
  assertSurvivingKeyReferencesOnKeyed(root, dec, keyToOriginalNode, 'knownTemplates multiline');
});

test('R3-P2: pure interface adapter storing attributes in WeakMap (no node.attrs, only getAttribute/setAttribute/removeAttribute) runs non-L3 patch-slots', () => {
  // Attributes live strictly inside a private WeakMap — no node.attrs or node.attributes at all.
  const attrStore = new WeakMap();
  const kidsStore = new WeakMap();

  const getAttrs = (node) => {
    let m = attrStore.get(node);
    if (!m) {
      m = new Map();
      attrStore.set(node, m);
    }
    return m;
  };
  const getKids = (node) => {
    if (node.nodeType === 3) return [];
    let arr = kidsStore.get(node);
    if (!arr) {
      arr = node.kids || [];
      kidsStore.set(node, arr);
    }
    return arr;
  };

  const makeEl = (tag) => {
    const n = { nodeType: 1, tagName: String(tag).toUpperCase(), parentNode: null };
    getKids(n);
    getAttrs(n);
    return n;
  };
  const makeText = (t) => ({ nodeType: 3, textVal: String(t), parentNode: null });
  const detach = (child) => {
    if (child.parentNode) {
      const pk = getKids(child.parentNode);
      const idx = pk.indexOf(child);
      if (idx !== -1) pk.splice(idx, 1);
    }
    child.parentNode = null;
  };

  const adapter = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (t) => makeText(t),
    isTextNode: (n) => Boolean(n && n.nodeType === 3),
    childrenOf: (n) => getKids(n),
    getText: (n) => (n.nodeType === 3 ? n.textVal : getKids(n).map((c) => adapter.getText(c)).join('')),
    setText: (target, value) => {
      const v = String(value);
      if (target.nodeType === 3) {
        target.textVal = v;
        return { changed: true, domWrites: 1 };
      }
      for (const c of getKids(target).slice()) adapter.removeChild(target, c);
      if (v !== '') adapter.insertBefore(target, makeText(v), null);
      return { changed: true };
    },
    insertBefore: (parent, child, before) => {
      detach(child);
      const ks = getKids(parent);
      const idx = before ? ks.indexOf(before) : -1;
      if (idx < 0) ks.push(child); else ks.splice(idx, 0, child);
      child.parentNode = parent;
      return true;
    },
    removeChild: (parent, child) => { detach(child); return true; },
    getAttribute: (node, name) => {
      const map = attrStore.get(node);
      const v = map && map.get(String(name).toLowerCase());
      return v === undefined ? null : v;
    },
    setAttribute: (node, name, value) => {
      const k = String(name).toLowerCase();
      const map = getAttrs(node);
      const prev = map.get(k);
      map.set(k, String(value));
      if (k === 'class') node._classStr = String(value);
      return { changed: prev !== String(value) };
    },
    removeAttribute: (node, name) => {
      const k = String(name).toLowerCase();
      getAttrs(node).delete(k);
      return { changed: true };
    },
    setInnerHTML: (rootNode, html) => {
      const parsed = parseHtml(html);
      for (const old of getKids(rootNode).slice()) adapter.removeChild(rootNode, old);
      const build = (vn) => {
        if (vn.type === 'text') return makeText(vn.text);
        const el = makeEl(vn.tag);
        for (const [k, v] of Object.entries(vn.attrs || {})) adapter.setAttribute(el, k, v);
        if ((vn.classes || []).length) adapter.setAttribute(el, 'class', vn.classes.join(' '));
        for (const c of vn.children || []) adapter.insertBefore(el, build(c), null);
        return el;
      };
      for (const vn of parsed.children || []) adapter.insertBefore(rootNode, build(vn), null);
      return { ok: true };
    },
  };

  const root = adapter.createElement('div');
  // Capture candidate attribute names (`data-v`) via knownTemplates so collectLiveDomSlots can probe them!
  const pipe = createFragmentPipeline({ domAdapter: adapter });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<div class="card" data-v="1"><span>A</span></div>',
    knownTemplates: ['<div class="card" data-v="${v}"><span>${t}</span></div>'],
  });

  // Verify collectLiveDomSlots sees `data-v` on custom WeakMap-attr node:
  const slots = collectLiveDomSlots(root, adapter, ['data-v']);
  const dataVSlot = slots.find((s) => s.kind === 'attr' && s.attrName === 'data-v');
  assert.ok(dataVSlot, 'collectLiveDomSlots finds data-v attr slot via getAttribute probing');
  assert.equal(dataVSlot.value, '1');

  // Pure attribute patch (text unchanged) -> real slot-attr route, 0 planReconcile calls, 0 L3:
  const p0 = pipe.getHostStats('h');
  const r0 = pipe.writeHtml('h', '<div class="card" data-v="2"><span>A</span></div>');
  const p1 = pipe.getHostStats('h');
  assert.equal(r0.route, 'slot-attr', `pure attr patch must take slot-attr route, got ${r0.route}`);
  assert.equal(p1.planReconcileCalls - p0.planReconcileCalls, 0, 'slot-attr patch runs 0 planReconcile');
  assert.equal(p1.slotPatchAttrCount - p0.slotPatchAttrCount, 1, 'slotPatchAttrCount incremented');
  assert.equal(p1.l3FallbackCount, 0);
  const cardDiv = adapter.childrenOf(root)[0];
  assert.equal(adapter.getAttribute(cardDiv, 'data-v'), '2');
  assert.equal(adapter.getAttribute(cardDiv, 'class'), 'card');
  assertWeakDomMatchesHtml(adapter, root, '<div class="card" data-v="2"><span>A</span></div>', ['data-v']);

  // Pure class + attr change on same skeleton (text unchanged) -> slot-attr route, 0 planReconcile:
  const p2 = pipe.getHostStats('h');
  const rClass = pipe.writeHtml('h', '<div class="card2" data-v="3"><span>A</span></div>');
  const p3 = pipe.getHostStats('h');
  assert.equal(rClass.route, 'slot-attr', `same-skeleton class patch must take slot-attr route, got ${rClass.route}`);
  assert.equal(p3.planReconcileCalls - p2.planReconcileCalls, 0, 'class slot patch runs 0 planReconcile');
  assert.equal(p3.slotPatchAttrCount - p2.slotPatchAttrCount, 1);
  assert.equal(p3.l3FallbackCount, 0);
  assert.equal(adapter.getAttribute(cardDiv, 'class'), 'card2');
  assert.equal(adapter.getAttribute(cardDiv, 'data-v'), '3');
  assertWeakDomMatchesHtml(adapter, root, '<div class="card2" data-v="3"><span>A</span></div>', ['data-v']);

  // Mixed attr + text change on same skeleton -> slot-l2-text route (still 0 planReconcile, 0 L3):
  const p4 = pipe.getHostStats('h');
  const r1 = pipe.writeHtml('h', '<div class="card2" data-v="4"><span>B</span></div>');
  const p5 = pipe.getHostStats('h');
  assert.equal(r1.route, 'slot-l2-text', `same-skeleton text patch must take slot-l2-text route, got route=${r1.route} reasons=${JSON.stringify(r1.reasons)}`);
  assert.equal(p5.planReconcileCalls - p4.planReconcileCalls, 0, 'slot-l2-text patch runs 0 planReconcile');
  assert.equal(p5.slotPatchL2TextCount - p4.slotPatchL2TextCount, 1);
  assert.equal(p5.l3FallbackCount, 0);
  assert.equal(adapter.getAttribute(root, 'data-v'), null, 'root host container attribute not touched');
  assert.equal(adapter.getAttribute(cardDiv, 'data-v'), '4');
  assert.equal(adapter.getAttribute(cardDiv, 'class'), 'card2');
  assertWeakDomMatchesHtml(adapter, root, '<div class="card2" data-v="4"><span>B</span></div>', ['data-v']);

  // Second class + text change on same skeleton -> non-L3 slot-l2-text with 0 planReconcile too:
  const p6 = pipe.getHostStats('h');
  const r2 = pipe.writeHtml('h', '<div class="card3" data-v="5"><span>C</span></div>');
  const p7 = pipe.getHostStats('h');
  assert.equal(r2.route, 'slot-l2-text');
  assert.equal(p7.planReconcileCalls - p6.planReconcileCalls, 0);
  assert.equal(p7.l3FallbackCount, 0);
  assert.equal(adapter.getAttribute(cardDiv, 'class'), 'card3');
  assert.equal(adapter.getAttribute(cardDiv, 'data-v'), '5');
  assertWeakDomMatchesHtml(adapter, root, '<div class="card3" data-v="5"><span>C</span></div>', ['data-v']);
});
