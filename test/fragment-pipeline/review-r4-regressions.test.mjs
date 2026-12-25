import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline, collectLiveDomSlots } from '../../src/fragment-pipeline/pipeline.mjs';
import { extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';
import {
  createTestDom,
  assertDomMatchesHtml,
  createWeakMapAttrAdapter,
  assertWeakDomMatchesHtml,
} from './helpers.mjs';

function walkElements(rootNode, adapter) {
  const out = [];
  const walk = (n) => {
    if (!n) return;
    const isTxt = adapter.isTextNode ? adapter.isTextNode(n) : n.nodeType === 3;
    if (isTxt) return;
    out.push(n);
    const kids = adapter.childrenOf ? adapter.childrenOf(n) : (n._children || []);
    for (const c of kids || []) walk(c);
  };
  const rootKids = adapter.childrenOf ? adapter.childrenOf(rootNode) : (rootNode._children || []);
  for (const c of rootKids || []) walk(c);
  return out;
}

function keyTokensOfNode(node, adapter) {
  const dk = adapter.getAttribute ? adapter.getAttribute(node, 'data-key') : (node.attrs && node.attrs['data-key']);
  const id = adapter.getAttribute ? adapter.getAttribute(node, 'id') : (node.attrs && node.attrs.id);
  const tokens = [];
  if (dk !== null && dk !== undefined && dk !== '') tokens.push('dk:' + String(dk));
  if (id !== null && id !== undefined && id !== '') tokens.push('id:' + String(id));
  return tokens;
}

function keyTokensOfParsedTree(children) {
  const tokens = new Set();
  const visit = (n) => {
    if (!n || n.type !== 'element') return;
    const a = n.attrs || {};
    if (a['data-key'] !== undefined && String(a['data-key']) !== '') tokens.add('dk:' + String(a['data-key']));
    if (a.id !== undefined && String(a.id) !== '') tokens.add('id:' + String(a.id));
    for (const c of n.children || []) visit(c);
  };
  for (const c of children || []) visit(c);
  return tokens;
}

function isAttachedViaInterface(rootNode, node, adapter) {
  const kidsOf = (n) => (adapter.childrenOf ? adapter.childrenOf(n) : (n._children || [])) || [];
  if (node.parentNode !== undefined) {
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 1000) {
      if (cur === rootNode) return true;
      const parent = cur.parentNode;
      if (!parent || !kidsOf(parent).includes(cur)) return false;
      cur = parent;
    }
    return cur === rootNode;
  }
  const scan = (parent, depth) => {
    if (depth > 1000) return false;
    const kids = kidsOf(parent);
    if (kids.includes(node)) return true;
    for (const k of kids) {
      if (k && !(adapter.isTextNode ? adapter.isTextNode(k) : k.nodeType === 3)) {
        if (scan(k, depth + 1)) return true;
      }
    }
    return false;
  };
  return scan(rootNode, 0);
}

function makeKeyedSnapshot(root, adapter) {
  const elements = walkElements(root, adapter);
  const nodes = [];
  const tokenToNodes = new Map();
  for (const el of elements) {
    const tokens = keyTokensOfNode(el, adapter);
    if (tokens.length) {
      nodes.push({ node: el, tokens, onclick: el.onclick });
      for (const t of tokens) {
        if (!tokenToNodes.has(t)) tokenToNodes.set(t, []);
        tokenToNodes.get(t).push(el);
      }
    }
  }
  return { nodes, tokenToNodes };
}

function assertKeyedContract(dom, root, html, dec, statsBefore, statsAfter, snap, label) {
  assertDomMatchesHtml(dom, root, html, label);

  // Ledger identity: immediate writes always conserve execution buckets === totalWrites.
  assert.equal(statsAfter.ledgerBalanced, true, `${label}: ledgerBalanced`);
  assert.equal(statsAfter.coalescedSuppressedCount, 0, `${label}: no coalesced suppression on immediate writes`);
  assert.equal(statsAfter.executionBucketSum, statsAfter.totalWrites, `${label}: executionBucketSum === totalWrites`);

  // 0 key renames on any original element that remains attached.
  for (const { node, tokens } of snap.nodes) {
    if (isAttachedViaInterface(root, node, dom)) {
      const curTokens = keyTokensOfNode(node, dom);
      assert.deepEqual(curTokens, tokens, `${label}: attached original node must never have its data-key/id renamed`);
    }
  }

  if (dec.route === 'keyed-reconcile') {
    assert.equal(statsAfter.keyedReconcileCount, statsBefore.keyedReconcileCount + 1, `${label}: keyedReconcileCount +1`);
    assert.equal(statsAfter.innerHtmlFullWrites, statsBefore.innerHtmlFullWrites, `${label}: keyed innerHtmlFullWrites unchanged`);
    assert.equal(statsAfter.l3FallbackCount, statsBefore.l3FallbackCount, `${label}: keyed l3FallbackCount unchanged`);

    const targetTokens = keyTokensOfParsedTree(parseHtml(html).children);
    const afterElements = walkElements(root, dom);
    const afterTokenToNodes = new Map();
    for (const el of afterElements) {
      for (const t of keyTokensOfNode(el, dom)) {
        if (!afterTokenToNodes.has(t)) afterTokenToNodes.set(t, []);
        afterTokenToNodes.get(t).push(el);
      }
    }
    for (const [token, origNodes] of snap.tokenToNodes.entries()) {
      if (origNodes.length !== 1 || !targetTokens.has(token)) continue;
      const origNode = origNodes[0];
      const found = afterTokenToNodes.get(token) || [];
      assert.ok(found.includes(origNode), `${label}: keyed-reconcile must keep original node reference for surviving key token ${token}`);
      assert.ok(isAttachedViaInterface(root, origNode, dom), `${label}: original node for ${token} still attached`);
      assert.equal(origNode.onclick, snap.nodes.find((e) => e.node === origNode).onclick, `${label}: original node onclick handler preserved for ${token}`);
    }
  } else {
    assert.equal(dec.route, 'l3', `${label}: non-keyed-reconcile structural result must be honest 'l3', got '${dec.route}'`);
    assert.equal(statsAfter.l3FallbackCount, statsBefore.l3FallbackCount + 1, `${label}: l3FallbackCount +1`);
    assert.equal(statsAfter.innerHtmlFullWrites, statsBefore.innerHtmlFullWrites + 1, `${label}: innerHtmlFullWrites +1`);
    assert.equal(statsAfter.keyedReconcileCount, statsBefore.keyedReconcileCount, `${label}: keyedReconcileCount NOT incremented on L3`);
  }
}

test('R4 P1-1 repro A: <div><ul><li data-key="k0">B</li></ul></div> newline indentation preserves li reference (or honest L3)', () => {
  const h0 = '<div><ul><li data-key="k0">B</li></ul></div>';
  const h1 = '<div><ul>\n  <li data-key="k0">B</li>\n</ul></div>';

  for (const adapt of [false, true]) {
    const dom = createTestDom();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: adapt });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: h0 });
    const liBefore = root._children[0]._children[0]._children[0];
    liBefore.onclick = 'handler-k0';
    const snap = makeKeyedSnapshot(root, dom);
    const s0 = pipe.getHostStats('h');
    const dec = pipe.writeHtml('h', h1);
    const s1 = pipe.getHostStats('h');
    assertKeyedContract(dom, root, h1, dec, s0, s1, snap, `repro A adapt=${adapt}`);

    // With allowBridgeKeyedAdaptation: true our genuine fragment plan reuses liBefore without any replaceNode:
    if (adapt) {
      assert.equal(dec.route, 'keyed-reconcile', `repro A with adaptation should achieve genuine keyed-reconcile`);
      const liAfter = root._children[0]._children[0]._children.find((n) => n.tagName === 'LI');
      assert.equal(liAfter, liBefore, 'li reference identical after whitespace-only change');
      assert.equal(liBefore.onclick, 'handler-k0');
      assert.equal(dec.opKinds.replaceNode || 0, 0, 'zero replaceNode ops on keyed path');
    }
  }
});

test('R4 P1-1 repro B: <li data-key="k4" id="id-k4"> newline indentation never replaceNode-swaps shell', () => {
  const h0 = '<ul><li data-key="k4" id="id-k4">B</li></ul>';
  const h1 = '<ul>\n  <li data-key="k4" id="id-k4">B</li>\n</ul>';

  for (const adapt of [false, true]) {
    const dom = createTestDom();
    const root = dom.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: adapt });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: h0 });
    const liBefore = root._children[0]._children[0];
    liBefore.onclick = 'handler-k4';
    const snap = makeKeyedSnapshot(root, dom);
    const s0 = pipe.getHostStats('h');
    const dec = pipe.writeHtml('h', h1);
    const s1 = pipe.getHostStats('h');
    assertKeyedContract(dom, root, h1, dec, s0, s1, snap, `repro B adapt=${adapt}`);

    if (adapt) {
      assert.equal(dec.route, 'keyed-reconcile');
      const liAfter = root._children[0]._children.find((n) => n.tagName === 'LI');
      assert.equal(liAfter, liBefore, 'li node reference preserved with both data-key and id present');
      assert.equal(liAfter.onclick, 'handler-k4');
      assert.equal(liAfter.attrs.id, 'id-k4');
      assert.equal(liAfter.attrs['data-key'], 'k4');
      assert.equal(dec.opKinds.replaceNode || 0, 0);
    }
  }
});

test('R4 P1-1 Hard Gate A: planner emitting replaceNode on a keyed <li> is rejected pre-DOM and falls to honest L3', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  let injectedCalled = false;
  const pipe = createFragmentPipeline({
    domAdapter: dom,
    allowBridgeKeyedAdaptation: true,
    planReconcile: (oldTree, tpl, slotData) => {
      void slotData;
      injectedCalled = true;
      const liVnode = (oldTree.children[0] && oldTree.children[0].children && oldTree.children[0].children[0]) || null;
      return {
        fullReplace: false,
        reason: null,
        ops: [
          { op: 'replaceNode', parent: oldTree.children[0] || 'root', parentId: 'root', oldNode: liVnode, oldNodeId: liVnode && liVnode.id, node: { type: 'element', id: 'fake-li', tag: 'li', attrs: { 'data-key': 'b' }, classes: [], style: {}, children: [] }, nodeId: 'fake-li' },
        ],
        tree: { type: 'root', id: 'root', tag: '#root', children: [] },
      };
    },
  });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<ul><li data-key="a">A</li><li data-key="b">B</li></ul>' });
  const liA = root._children[0]._children[0];
  liA.onclick = 'handler-a';
  const s0 = pipe.getHostStats('h');
  const dec = pipe.writeHtml('h', '<ul><li data-key="b">B</li><li data-key="c">C</li></ul>');
  const s1 = pipe.getHostStats('h');
  assert.equal(injectedCalled, true, 'injected planner was invoked');
  assert.equal(dec.route, 'l3', 'Hard Gate A must reject replaceNode plan and report honest l3');
  assert.equal(s1.l3FallbackCount - s0.l3FallbackCount, 1);
  assert.equal(s1.innerHtmlFullWrites - s0.innerHtmlFullWrites, 1);
  assert.equal(s1.keyedReconcileCount - s0.keyedReconcileCount, 0);
  assertDomMatchesHtml(dom, root, '<ul><li data-key="b">B</li><li data-key="c">C</li></ul>');
});

test('R4 P1-1 custom applyOps removing nodeB and inserting a same-key clone is caught and falls to honest L3', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: true });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<ul><li data-key="a">A</li><li data-key="b">B</li></ul>' });
  const ul = root._children[0];
  const liA = ul._children[0];
  const liB = ul._children[1];
  liB.onclick = 'handler-b';
  liA.onclick = 'handler-a';
  const s0 = pipe.getHostStats('h');

  const dec = pipe.writeHtml('h', '<ul><li data-key="b">B</li><li data-key="c">C</li></ul>', {
    applyOps(rn, ops, meta, adapter) {
      void ops; void meta;
      // Malicious / buggy custom applier: destroys surviving nodeB and puts a clone with the same key:
      const cloneB = adapter.createElement('li');
      adapter.setAttribute(cloneB, 'data-key', 'b');
      adapter.setText(cloneB, 'B');
      adapter.insertBefore(ul, cloneB, liB);
      adapter.removeChild(ul, liB);
      adapter.removeChild(ul, liA);
      const freshC = adapter.createElement('li');
      adapter.setAttribute(freshC, 'data-key', 'c');
      adapter.setText(freshC, 'C');
      adapter.insertBefore(ul, freshC, null);
      return { applied: true, needsFallback: false, appliedOps: ['custom-swap'] };
    },
  });
  const s1 = pipe.getHostStats('h');
  assert.equal(dec.route, 'l3', `custom applyOps replacing surviving keyed node must not report keyed-reconcile, got ${dec.route}`);
  assert.equal(s1.keyedReconcileCount - s0.keyedReconcileCount, 0, 'keyedReconcileCount delta 0');
  assert.equal(s1.l3FallbackCount - s0.l3FallbackCount, 1, 'l3FallbackCount delta 1');
  assert.equal(s1.innerHtmlFullWrites - s0.innerHtmlFullWrites, 1, 'innerHtmlFullWrites delta 1');
  assert.equal(liB.parentNode, null, 'old liB stays detached after L3 full rebuild');
  assertDomMatchesHtml(dom, root, '<ul><li data-key="b">B</li><li data-key="c">C</li></ul>');
});

test('R4 P1-1 fuzz: 3,000 chains x 3 writes (9,000 writes) with allowBridgeKeyedAdaptation:true have 0 renames, 0 DOM diffs, 0 surviving ref loss, exact ledger', (t) => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length) % arr.length];

  const wrapBuilders = [
    (inner) => `<ul>${inner}</ul>`,
    (inner) => `<div class="wrap"><ul>${inner}</ul></div>`,
    (inner) => `items:<ul>${inner}</ul>`,
    (inner) => `<div class="wrap"><header>H</header><ul>${inner}</ul></div>`,
    (inner) => `<div><ul>${inner}</ul></div>`,
  ];

  // Homogeneous per-list attribute schema (realistic list items: same attr keys, varying values),
  // with random key permutations/subsets, optional class/empty-class/id, and random indentation whitespace.
  const makeListHtml = (shapeIdx, itemTag, idPrefix, schema) => {
    const count = Math.floor(rand() * 4) + 1;
    const keyPool = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5'];
    const chosenKeys = [];
    for (let i = 0; i < count; i += 1) {
      if (chosenKeys.length === 0 || (rand() < 0.85 && keyPool.length > 0)) {
        const idx = Math.floor(rand() * keyPool.length);
        chosenKeys.push(keyPool.splice(idx, 1)[0]);
      } else {
        chosenKeys.push(pick(keyPool));
      }
    }
    if (rand() < 0.7) {
      // Fisher-Yates shuffle (deterministic):
      for (let i = chosenKeys.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = chosenKeys[i];
        chosenKeys[i] = chosenKeys[j];
        chosenKeys[j] = tmp;
      }
    }

    const items = chosenKeys.map((k) => {
      const attrs = [];
      if (schema.keyKind === 'dk') attrs.push(`data-key="${k}"`);
      else if (schema.keyKind === 'id') attrs.push(`id="${idPrefix}-${k}"`);
      else attrs.push(`data-key="${k}"`, `id="${idPrefix}-${k}"`);
      if (schema.hasClass) attrs.push(`class="${pick(['row', 'row active', 'alt', ''])}"`);
      if (schema.hasTitle) attrs.push(`title="${pick(['t1', 't2', 't3'])}"`);
      const text = pick(['A', 'B', 'C', `v${k}`, '']);
      return `<${itemTag} ${attrs.join(' ')}>${text}</${itemTag}>`;
    });

    const wsChoices = ['', '\n  ', '\n', ' ', '  '];
    let inner = '';
    if (rand() < 0.6) inner += pick(wsChoices);
    for (let i = 0; i < items.length; i += 1) {
      inner += items[i];
      if (i < items.length - 1 || rand() < 0.6) inner += pick(wsChoices);
    }
    return wrapBuilders[shapeIdx](inner);
  };

  const dom = createTestDom();
  const pipe = createFragmentPipeline({ domAdapter: dom, allowBridgeKeyedAdaptation: true });
  const CHAINS = 3000;
  let totalWritesChecked = 0;
  let keyedTotal = 0;
  let l3Total = 0;
  let survivingRefChecks = 0;

  for (let c = 0; c < CHAINS; c += 1) {
    const hid = 'fz' + c;
    const shapeIdx = Math.floor(rand() * wrapBuilders.length);
    const itemTag = pick(['li', 'li', 'li', 'div']);
    const idPrefix = 'id' + c;
    const schema = {
      keyKind: pick(['dk', 'dk', 'id', 'both']),
      hasClass: rand() < 0.7,
      hasTitle: rand() < 0.35,
    };
    const h0 = makeListHtml(shapeIdx, itemTag, idPrefix, schema);
    const root = dom.createElement('div');
    pipe.registerFragmentHost(hid, { rootNode: root, htmlInitial: h0 });

    for (let step = 0; step < 3; step += 1) {
      const targetHtml = makeListHtml(shapeIdx, itemTag, idPrefix, schema);
      const snap = makeKeyedSnapshot(root, dom);
      // Attach handlers to keyed nodes before write so swap-shell losses are observable:
      for (const { node } of snap.nodes) {
        const k = keyTokensOfNode(node, dom)[0] || 'k';
        node.onclick = `handler-${k}`;
      }
      const origOnclick = new Map(snap.nodes.map((e) => [e.node, e.node.onclick]));

      const s0 = pipe.getHostStats(hid);
      const dec = pipe.writeHtml(hid, targetHtml);
      const s1 = pipe.getHostStats(hid);
      const label = `chain ${c} step ${step} shape ${shapeIdx}`;

      assertDomMatchesHtml(dom, root, targetHtml, `${label}: DOM must equal parseHtml(target)`);
      assert.equal(s1.ledgerBalanced, true, `${label}: ledger balanced`);
      assert.equal(s1.executionBucketSum, s1.totalWrites, `${label}: execution buckets sum === totalWrites`);
      assert.equal(s1.keyedReconcileCount - s0.keyedReconcileCount, dec.route === 'keyed-reconcile' ? 1 : 0, `${label}: keyedReconcileCount delta matches route`);

      // 0 renames on surviving attached original nodes:
      for (const { node, tokens } of snap.nodes) {
        if (isAttachedViaInterface(root, node, dom)) {
          assert.deepEqual(keyTokensOfNode(node, dom), tokens, `${label}: attached original node key renamed`);
        }
      }

      const targetTokens = keyTokensOfParsedTree(parseHtml(targetHtml).children);
      if (dec.route === 'keyed-reconcile') {
        keyedTotal += 1;
        const afterEls = walkElements(root, dom);
        const afterTokenMap = new Map();
        for (const el of afterEls) {
          for (const t of keyTokensOfNode(el, dom)) {
            if (!afterTokenMap.has(t)) afterTokenMap.set(t, []);
            afterTokenMap.get(t).push(el);
          }
        }
        for (const [token, origNodes] of snap.tokenToNodes.entries()) {
          if (origNodes.length !== 1 || !targetTokens.has(token)) continue;
          const origNode = origNodes[0];
          survivingRefChecks += 1;
          assert.ok(isAttachedViaInterface(root, origNode, dom), `${label}: surviving key ${token} original node detached on keyed-reconcile (swap-shell!)`);
          assert.ok((afterTokenMap.get(token) || []).includes(origNode), `${label}: surviving key ${token} points to a different node object on keyed-reconcile`);
          assert.equal(origNode.onclick, origOnclick.get(origNode), `${label}: onclick preserved on original node ${token}`);
        }
      } else {
        l3Total += 1;
      }
      totalWritesChecked += 1;
    }
    pipe.unregisterFragmentHost(hid);
  }

  assert.equal(totalWritesChecked, 9000, '9,000 fuzz writes executed (>= 2,000 required)');
  t.diagnostic(`fuzz summary: writes=${totalWritesChecked}, keyedReconcile=${keyedTotal}, nonKeyed(l3)=${l3Total}, survivingRefChecks=${survivingRefChecks}`);
  assert.ok(keyedTotal > 500, `fuzz must genuinely exercise keyed-reconcile (got ${keyedTotal})`);
  assert.ok(l3Total > 50, `fuzz must also exercise honest L3 (got ${l3Total})`);
  assert.ok(survivingRefChecks > 2000, `fuzz must verify many surviving keyed references (got ${survivingRefChecks})`);
});

test('R4 P2-1: collectLiveDomSlots sequence aligns 100% with M63 extractFragmentSkeleton across class/style empty/absent/non-empty matrix', () => {
  const snippets = [];
  const classCases = ['', ' class=""', ' class="wrap"', ' class="a b"'];
  const styleCases = ['', ' style=""', ' style="color: red"', ' style="color:red;display:block"'];
  const titleCases = ['', ' title="t"'];
  for (const cls of classCases) {
    for (const st of styleCases) {
      for (const ti of titleCases) {
        const s1Cls = cls === '' ? '' : (cls === ' class=""' ? ' class=""' : ' class="inner"');
        const s2St = st === '' ? '' : (st === ' style=""' ? ' style=""' : ' style="font-size: 12px"');
        snippets.push(`<div${ti}${cls}${st}><span${s1Cls}>A</span><span${s2St}>B</span>tail</div>`);
      }
    }
  }

  for (const html of snippets) {
    // Default adapter:
    const dom = createTestDom();
    const root = dom.createElement('div');
    dom.setInnerHTML(root, html);
    const live = collectLiveDomSlots(root, dom).map((s) => ({ kind: s.kind, attrName: s.attrName, slotIndex: s.slotIndex, path: s.path }));
    const ref = extractFragmentSkeleton(html).slots.map((s) => ({ kind: s.kind, attrName: s.attrName, slotIndex: s.slotIndex, path: s.path }));
    assert.deepEqual(live, ref, `default adapter slot sequence mismatch for ${html}`);

    // Strict WeakMap pure-interface adapter (exercises getAttribute probing path):
    const wAdapter = createWeakMapAttrAdapter();
    const wRoot = wAdapter.createElement('div');
    wAdapter.setInnerHTML(wRoot, html);
    const wLive = collectLiveDomSlots(wRoot, wAdapter).map((s) => ({ kind: s.kind, attrName: s.attrName, slotIndex: s.slotIndex, path: s.path }));
    assert.deepEqual(wLive, ref, `WeakMap adapter slot sequence mismatch for ${html}`);
  }
});

test('R4 P2-1: WeakMap adapter class="wrap" slot present -> text patch writes first <span> text node directly with 0 planReconcile and no wrong sibling intermediate state', () => {
  const adapter = createWeakMapAttrAdapter();
  const root = adapter.createElement('div');
  const callbacks = [];
  let firstSpanTextNode = null;

  const pipe = createFragmentPipeline({
    domAdapter: adapter,
    onL2TextUpdate: (hostId, slotInfo, newText) => {
      callbacks.push({
        hostId,
        slotIndex: slotInfo.slotIndex,
        newText,
        textNode: slotInfo.textNode,
        isFirstSpanText: slotInfo.textNode === firstSpanTextNode,
        nodeTextAtCallback: slotInfo.textNode && slotInfo.textNode.textContent,
        adapterTextAtCallback: slotInfo.textNode ? adapter.getText(slotInfo.textNode) : null,
        wholeRootTextAtCallback: adapter.getText(root),
      });
    },
  });
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div class="wrap"><span>A</span><span>B</span></div>' });

  const wrapDiv = adapter.childrenOf(root)[0];
  const firstSpan = adapter.childrenOf(wrapDiv)[0];
  const secondSpan = adapter.childrenOf(wrapDiv)[1];
  firstSpanTextNode = adapter.childrenOf(firstSpan)[0];

  const s0 = pipe.getHostStats('h');
  const dec = pipe.writeHtml('h', '<div class="wrap"><span>A2</span><span>B</span></div>');
  const s1 = pipe.getHostStats('h');

  assert.equal(dec.route, 'slot-l2-text', `expected real slot-l2-text patch route, got ${dec.route}`);
  assert.equal(s1.slotPatchL2TextCount - s0.slotPatchL2TextCount, 1);
  assert.equal(s1.planReconcileCalls - s0.planReconcileCalls, 0, 'patch-slots text path ran 0 planReconcile');
  assert.equal(s1.keyedReconcileCount - s0.keyedReconcileCount, 0, 'did not mask wrong slot write via keyed-reconcile');
  assert.equal(s1.l3FallbackCount - s0.l3FallbackCount, 0);

  assert.equal(callbacks.length, 1, 'onL2TextUpdate fired exactly once');
  assert.equal(callbacks[0].isFirstSpanText, true, 'onL2TextUpdate slotInfo.textNode IS first span text node');
  assert.equal(callbacks[0].textNode, firstSpanTextNode);
  assert.equal(callbacks[0].nodeTextAtCallback, 'A2', 'textContent at callback time already A2');
  assert.equal(callbacks[0].adapterTextAtCallback, 'A2');
  assert.equal(callbacks[0].wholeRootTextAtCallback, 'A2B', 'DOM text at callback time is A2B (never AA2)');

  assert.equal(adapter.getText(firstSpan), 'A2');
  assert.equal(adapter.getText(secondSpan), 'B');
  assert.equal(adapter.getText(root), 'A2B');
  assert.equal(adapter.childrenOf(adapter.childrenOf(root)[0])[0], firstSpan, 'first span element reference unchanged');
  assert.equal(adapter.childrenOf(adapter.childrenOf(root)[0])[1], secondSpan, 'second span element reference unchanged');
  assertWeakDomMatchesHtml(adapter, root, '<div class="wrap"><span>A2</span><span>B</span></div>', ['class']);
});

test('R4 P2-2: WeakMap adapter unknown dynamic attribute data-custom-xyz is tracked, removed (immediate + coalesce), updated and never falsely noop', () => {
  // 1) Immediate removal of htmlInitial attribute not present in target HTML:
  {
    const adapter = createWeakMapAttrAdapter();
    const root = adapter.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: adapter });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div data-custom-xyz="1">A</div>' });
    const initialChild = adapter.childrenOf(root)[0];
    assert.equal(adapter.getAttribute(initialChild, 'data-custom-xyz'), '1');

    const s0 = pipe.getHostStats('h');
    const dec = pipe.writeHtml('h', '<div>A</div>');
    const s1 = pipe.getHostStats('h');
    assert.notEqual(dec.route, 'noop', `must NOT report noop while data-custom-xyz still on DOM, got route=${dec.route}`);
    assert.equal(dec.noop, false);
    const child = adapter.childrenOf(root)[0];
    assert.equal(adapter.getAttribute(child, 'data-custom-xyz'), null, 'data-custom-xyz removed from real DOM');
    assertWeakDomMatchesHtml(adapter, root, '<div>A</div>', ['data-custom-xyz']);
    assert.equal(pipe.getHostState('h').lastCommittedHtml, '<div>A</div>', 'lastCommittedHtml reflects true DOM without attribute');
    assert.equal(s1.noopCount - s0.noopCount, 0, 'noopCount not incremented for this write');

    // Same HTML again -> now legitimately noop, attribute still absent:
    const rNoop = pipe.writeHtml('h', '<div>A</div>');
    assert.equal(rNoop.route, 'noop', 'repeat identical write after convergence is noop');
    assert.equal(adapter.getAttribute(adapter.childrenOf(root)[0], 'data-custom-xyz'), null);
  }

  // 2) External raw adapter.setAttribute adding known-name attribute behind pipeline's back must also break noop:
  {
    const adapter = createWeakMapAttrAdapter();
    const root = adapter.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: adapter });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div data-custom-xyz="1">A</div>' });
    // Replace with clean version first so current HTML is '<div>A</div>', then externally re-add known attr:
    pipe.writeHtml('h', '<div>A</div>');
    const el = adapter.childrenOf(root)[0];
    adapter.setAttribute(el, 'data-custom-xyz', 'external-9'); // bypass pipeline directly on adapter
    const dec = pipe.writeHtml('h', '<div>A</div>');
    assert.notEqual(dec.route, 'noop', 'external re-addition of known attribute must prevent blind string-equality noop');
    const liveChildAfter = adapter.childrenOf(root)[0];
    assert.equal(adapter.getAttribute(liveChildAfter, 'data-custom-xyz'), null, 'pipeline reconciled live DOM so external attribute removed');
    assertWeakDomMatchesHtml(adapter, root, '<div>A</div>', ['data-custom-xyz']);
  }

  // 3) Coalesce: write data-custom-xyz='2' then coalesce write HTML without it and flush -> attribute gone:
  {
    const adapter = createWeakMapAttrAdapter();
    const root = adapter.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: adapter, coalesce: true });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div data-custom-xyz="1">A</div>' });

    pipe.writeHtml('h', '<div data-custom-xyz="2">A</div>', { coalesce: true });
    pipe.flush('h');
    assert.equal(adapter.getAttribute(adapter.childrenOf(root)[0], 'data-custom-xyz'), '2', 'coalesced write set data-custom-xyz=2');

    pipe.writeHtml('h', '<div>A</div>', { coalesce: true });
    pipe.flush('h');
    assert.equal(adapter.getAttribute(adapter.childrenOf(root)[0], 'data-custom-xyz'), null, 'coalesced removal write removed data-custom-xyz');
    assertWeakDomMatchesHtml(adapter, root, '<div>A</div>', ['data-custom-xyz']);

    // Coalesce overwrite before flush (2 queued writes merged into final flush):
    pipe.writeHtml('h', '<div data-custom-xyz="7">A</div>', { coalesce: true });
    pipe.writeHtml('h', '<div>A</div>', { coalesce: true });
    pipe.flush('h');
    assert.equal(adapter.getAttribute(adapter.childrenOf(root)[0], 'data-custom-xyz'), null, 'merged coalesced writes ending without attr leave no residual attr');
    assertWeakDomMatchesHtml(adapter, root, '<div>A</div>', ['data-custom-xyz']);
  }

  // 4) Update value of unknown dynamic attribute 1 -> 2 -> 3 (never stuck at old value, non-L3 slot patch):
  {
    const adapter = createWeakMapAttrAdapter();
    const root = adapter.createElement('div');
    const pipe = createFragmentPipeline({ domAdapter: adapter });
    pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: '<div data-custom-xyz="1">A</div>' });
    const el = adapter.childrenOf(root)[0];

    for (const nextVal of ['2', '3', '4']) {
      const s0 = pipe.getHostStats('h');
      const dec = pipe.writeHtml('h', `<div data-custom-xyz="${nextVal}">A</div>`);
      const s1 = pipe.getHostStats('h');
      assert.equal(adapter.getAttribute(el, 'data-custom-xyz'), nextVal, `data-custom-xyz updated to ${nextVal}`);
      assert.equal(dec.route, 'slot-attr', `same-skeleton custom attr value change uses slot-attr route, got ${dec.route}`);
      assert.equal(s1.planReconcileCalls - s0.planReconcileCalls, 0, '0 planReconcile on custom attr slot-attr patch');
      assert.equal(s1.slotPatchAttrCount - s0.slotPatchAttrCount, 1);
      assertWeakDomMatchesHtml(adapter, root, `<div data-custom-xyz="${nextVal}">A</div>`, ['data-custom-xyz']);
    }
  }
});
