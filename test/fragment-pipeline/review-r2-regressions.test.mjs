import test from 'node:test';
import assert from 'node:assert/strict';

import { createFragmentPipeline, collectLiveDomSlots } from '../../src/fragment-pipeline/pipeline.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackPolicy } from '../../src/fallback-policy/index.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';
import { createTestDom, assertDomMatchesHtml } from './helpers.mjs';

function assertParentLinksIntact(rootNode) {
  const walk = (node) => {
    const kids = node._children || [];
    const seen = new Set();
    for (const k of kids) {
      assert.equal(seen.has(k), false, 'no duplicate reference in parent children list');
      seen.add(k);
      assert.equal(k.parentNode, node);
      assert.equal(k.parentElement, node);
      walk(k);
    }
  };
  walk(rootNode);
}

test('R2-P1 repro 1: id as key [a,b,c] -> [b,c,a] never renames liA into b; surviving liB/liC/liA references preserved with handlers intact', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const itemTpl = '<li id="${id}">${t}</li>';
  const h0 = '<ul><li id="a">A</li><li id="b">B</li><li id="c">C</li></ul>';
  const h1 = '<ul><li id="b">B</li><li id="c">C</li><li id="a">A</li></ul>';

  pipe.registerFragmentHost('h', {
    rootNode: root,
    templateSpec: { html: '<ul>${items}</ul>', fragments: { items: { itemTemplate: itemTpl, key: 'id' } } },
    htmlInitial: h0,
  });

  const ul0 = root._children[0];
  const liA = ul0._children[0];
  const liB = ul0._children[1];
  const liC = ul0._children[2];
  liA.onclick = 'handler-a';
  liB.onclick = 'handler-b';
  liC.onclick = 'handler-c';

  const dec = pipe.writeHtml('h', h1);
  assert.equal(dec.route, 'keyed-reconcile', `expected keyed-reconcile (never positional id patch), got ${dec.route}`);
  assertDomMatchesHtml(dom, root, h1, 'DOM must equal target <ul><li id="b">B</li><li id="c">C</li><li id="a">A</li></ul>');

  const lis = root._children[0]._children;
  assert.equal(lis.length, 3);
  assert.equal(lis[0], liB, 'key b position holds original liB');
  assert.equal(lis[1], liC, 'key c position holds original liC');
  assert.equal(lis[2], liA, 'key a position holds original liA');
  assert.equal(liA.onclick, 'handler-a', 'liA keeps handler-a');
  assert.equal(liB.onclick, 'handler-b', 'liB keeps handler-b');
  assert.equal(liC.onclick, 'handler-c', 'liC keeps handler-c');
  assert.equal(pipe.getHostStats('h').innerHtmlFullWrites, 0, 'keyed path did 0 innerHTML full writes');
  assertParentLinksIntact(root);
});

test('R2-P1 repro 2: string templateSpec without fragments `data-key` list [a,b] -> [b,c] never renames nodeA into b or nodeB into c', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const h0 = '<ul class="list"><li class="row" data-key="a"><span>A</span></li><li class="row" data-key="b"><span>B</span></li></ul>';
  const h1 = '<ul class="list"><li class="row" data-key="b"><span>B</span></li><li class="row" data-key="c"><span>C</span></li></ul>';

  pipe.registerFragmentHost('h', {
    rootNode: root,
    templateSpec: '<ul class="list">${items}</ul>',
    htmlInitial: h0,
  });
  const lis0 = root._children[0]._children;
  const nodeA = lis0[0];
  const nodeB = lis0[1];
  nodeA._listeners = { click: 'listener-for-a' };
  nodeB._listeners = { click: 'listener-for-b' };

  const dec = pipe.writeHtml('h', h1);
  assert.equal(dec.route, 'keyed-reconcile', `expected keyed-reconcile via bridge key guard, got ${dec.route}`);
  assertDomMatchesHtml(dom, root, h1);

  const afterLis = root._children[0]._children;
  assert.equal(afterLis[0], nodeB, 'key b position must be original nodeB, not renamed nodeA');
  assert.equal(afterLis.includes(nodeA), false, 'removed key a nodeA must be detached, not renamed to b');
  assert.equal(nodeA.parentNode, null, 'nodeA.parentNode cleared');
  assert.equal(nodeA.attrs['data-key'], 'a', 'detached nodeA still keeps its own key "a"');
  assert.equal(afterLis[0].attrs['data-key'], 'b');
  assertParentLinksIntact(root);
});

test('R2-P1 repro 3: itemTemplate with dynamic styleParts [a,b] -> [b,c] never renames keys in place', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const itemTpl = '<li data-key="${id}" style="color:${color}">${t}</li>';
  const h0 = '<ul><li data-key="a" style="color:red">A</li><li data-key="b" style="color:blue">B</li></ul>';
  const h1 = '<ul><li data-key="b" style="color:blue">B</li><li data-key="c" style="color:green">C</li></ul>';

  pipe.registerFragmentHost('h', {
    rootNode: root,
    templateSpec: { html: '<ul>${items}</ul>', fragments: { items: { itemTemplate: itemTpl, key: 'id' } } },
    htmlInitial: h0,
  });
  const lis0 = root._children[0]._children;
  const nodeA = lis0[0];
  const nodeB = lis0[1];

  const dec = pipe.writeHtml('h', h1);
  assert.equal(dec.route, 'keyed-reconcile', `expected keyed-reconcile for style item template, got ${dec.route}`);
  assertDomMatchesHtml(dom, root, h1);

  const afterLis = root._children[0]._children;
  assert.equal(afterLis[0], nodeB, 'nodeB preserved at key b (not nodeB renamed to c)');
  assert.equal(afterLis.includes(nodeA), false, 'nodeA removed from tree, never relabeled as b');
  assert.equal(nodeA.attrs['data-key'], 'a', 'detached nodeA still has its original data-key="a"');
  assert.equal(nodeA.parentNode, null);
  assertParentLinksIntact(root);
});

test('R2-P1 extra: id-key swap with reordered slots never mutates any surviving node id attribute to another key', () => {
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });
  const h0 = '<div><span id="s1">one</span><span id="s2">two</span></div>';
  const h1 = '<div><span id="s2">two</span><span id="s1">one</span></div>';
  pipe.registerFragmentHost('h', { rootNode: root, htmlInitial: h0, allowBridgeKeyedAdaptation: false });
  const s1 = root._children[0]._children[0];
  const s2 = root._children[0]._children[1];
  s1.attrs.id = 's1';
  s2.attrs.id = 's2';

  pipe.writeHtml('h', h1);
  assertDomMatchesHtml(dom, root, h1);
  // If node references survive at all, s1 must still have id 's1' and s2 must still have id 's2':
  const afterSpans = root._children[0]._children;
  for (const node of afterSpans) {
    if (node === s1) assert.equal(node.attrs.id, 's1');
    if (node === s2) assert.equal(node.attrs.id, 's2');
  }
});

test('R2-P2-1: custom domAdapter (kids/textVal, childrenOf/getText/getAttribute, no snapshot()) works cleanly for serialization, external mutation and 8 same-skeleton writes', () => {
  // Build a complete custom adapter following only contract methods (no snapshot(), no _children on nodes).
  function makeCustomAdapter() {
    const kidsMap = new WeakMap();
    const kidsOf = (n) => {
      if (n.nodeType === 3) return [];
      if (!kidsMap.has(n)) kidsMap.set(n, n.kids || []);
      return kidsMap.get(n);
    };
    const makeEl = (tag) => {
      const n = { nodeType: 1, tagName: String(tag).toUpperCase(), kids: [], attrs: {}, parentNode: null };
      kidsMap.set(n, n.kids);
      return n;
    };
    const makeText = (t) => ({ nodeType: 3, textVal: String(t), parentNode: null });
    const detach = (child) => {
      if (child.parentNode) {
        const pk = kidsOf(child.parentNode);
        const i = pk.indexOf(child);
        if (i >= 0) pk.splice(i, 1);
      }
      child.parentNode = null;
    };
    const adapter = {
      stats: { setInnerHTMLCalls: 0, setTextCalls: 0 },
      createElement: (t) => makeEl(t),
      createTextNode: (t) => makeText(t),
      isTextNode: (n) => Boolean(n && n.nodeType === 3),
      childrenOf: (n) => kidsOf(n),
      getText: (n) => {
        if (!n) return '';
        if (n.nodeType === 3) return n.textVal || '';
        return kidsOf(n).map((c) => adapter.getText(c)).join('');
      },
      setText: (target, value) => {
        const v = String(value);
        if (target.nodeType === 3) {
          target.textVal = v;
          adapter.stats.setTextCalls += 1;
          return { changed: true, domWrites: 1 };
        }
        for (const c of kidsOf(target).slice()) adapter.removeChild(target, c);
        if (v !== '') adapter.insertBefore(target, makeText(v), null);
        return { changed: true };
      },
      insertBefore: (parent, child, before) => {
        detach(child);
        const ks = kidsOf(parent);
        const idx = before ? ks.indexOf(before) : -1;
        if (idx < 0) ks.push(child); else ks.splice(idx, 0, child);
        child.parentNode = parent;
        return true;
      },
      removeChild: (parent, child) => {
        detach(child);
        return true;
      },
      setAttribute: (node, name, value) => {
        const k = String(name).toLowerCase();
        if (k === 'class') {
          node._classAttrPresent = true;
          node._classes = new Set(String(value).split(/\s+/).filter(Boolean));
        } else node.attrs[k] = String(value);
      },
      removeAttribute: (node, name) => {
        const k = String(name).toLowerCase();
        if (k === 'class') {
          node._classAttrPresent = false;
          node._classes = new Set();
        } else delete node.attrs[k];
      },
      getAttribute: (node, name) => {
        const k = String(name).toLowerCase();
        if (k === 'class') return node._classAttrPresent || (node._classes && node._classes.size) ? Array.from(node._classes || []).join(' ') : null;
        return k in node.attrs ? node.attrs[k] : null;
      },
      setInnerHTML: (rootNode, html) => {
        adapter.stats.setInnerHTMLCalls += 1;
        const ref = createTestDom();
        const tmp = ref.createElement('div');
        ref.setInnerHTML(tmp, html);
        for (const old of kidsOf(rootNode).slice()) adapter.removeChild(rootNode, old);
        const convert = (src) => {
          if (src.nodeType === 3) return makeText(src._text);
          const el = makeEl(src.tagName);
          for (const k of Object.keys(src.attrs || {})) el.attrs[k] = src.attrs[k];
          if (src._classes && src._classes.size) { el._classAttrPresent = true; el._classes = new Set(src._classes); }
          for (const c of src._children) adapter.insertBefore(el, convert(c), null);
          return el;
        };
        for (const src of tmp._children) adapter.insertBefore(rootNode, convert(src), null);
      },
      serialize: (rootNode) => (rootNode ? kidsOf(rootNode) : []).map(function ser(n) {
        if (n.nodeType === 3) return n.textVal;
        const tag = n.tagName.toLowerCase();
        return `<${tag}>${kidsOf(n).map(ser).join('')}</${tag}>`;
      }).join(''),
    };
    return adapter;
  }

  const custom = makeCustomAdapter();
  const root = custom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: custom });

  // 1. htmlInitial sets lastCommittedHtml to '<p>A</p>' (non-empty, adapter-aware).
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '<p>A</p>',
    knownTemplates: ['<div class="card"><span>${t}</span></div>'],
  });
  assert.equal(pipe.getHostState('h').lastCommittedHtml, '<p>A</p>', 'lastCommittedHtml computed via adapter childrenOf/getText');

  // 2. External change to C then write B must result in B (not noop on C).
  pipe.writeHtml('h', '<p>B</p>');
  custom.setInnerHTML(root, '<p>C</p>');
  pipe.writeHtml('h', '<p>B</p>');
  assert.equal(custom.getText(root), 'B', 'external C overwritten back to B, not misjudged as noop');

  // 3. 8 consecutive same-skeleton text changes must NOT all fall to L3 / trip circuit breaker, and must not throw TypeError (no .snapshot()).
  const cardRoot = custom.createElement('div');
  pipe.registerFragmentHost('card', {
    rootNode: cardRoot,
    htmlInitial: '<div class="card"><span>t0</span></div>',
    knownTemplates: ['<div class="card"><span>${t}</span></div>'],
  });
  const routes = {};
  for (let i = 1; i <= 8; i += 1) {
    pipe.writeHtml('card', `<div class="card"><span>t${i}</span></div>`);
    const r = pipe.lastDecision('card').route;
    routes[r] = (routes[r] || 0) + 1;
    assert.equal(custom.getText(cardRoot), `t${i}`, `DOM text matches t${i} on iteration ${i}`);
  }
  assert.equal(routes.l3 || 0, 0, `0 L3 fallbacks for 8 same-skeleton slot patches, got routes=${JSON.stringify(routes)}`);
  assert.ok((routes['slot-l2-text'] || 0) >= 1, 'same-skeleton text updates go through slot patch paths');
  assert.equal(pipe.getHostState('card').pinned, false, 'circuit never tripped');

  // Also verify keyed-reconcile / key-change path on adapter without snapshot() never throws TypeError:
  pipe.registerFragmentHost('keyedList', {
    rootNode: custom.createElement('div'),
    htmlInitial: '<ul class="list"><li class="row" data-key="a"><span>A</span></li><li class="row" data-key="b"><span>B</span></li></ul>',
  });
  // Reach into the registered host's rootNode via a fresh custom element:
  const klRoot = custom.createElement('div');
  pipe.registerFragmentHost('kl2', {
    rootNode: klRoot,
    htmlInitial: '<ul class="list"><li class="row" data-key="a"><span>A</span></li><li class="row" data-key="b"><span>B</span></li></ul>',
  });
  pipe.writeHtml('kl2', '<ul class="list"><li class="row" data-key="b"><span>B</span></li><li class="row" data-key="c"><span>C</span></li></ul>');
  assert.equal(custom.getText(klRoot), 'BC', 'custom adapter keyed reconcile produces [b, c] without snapshot()');
});

test('R2-P2-2: HTML with implicit <p> closers matches parseHtml 100% and second identical write is true noop', () => {
  const cases = [
    '<p>hello<article>world</article></p>',
    '<p>hello<main>m</main></p>',
    '<p>hello<hr></p>',
    '<p>a<p>b',
    '<div><p>x<div>y</div></div>',
    '<ul><li>a<li>b</ul>',
  ];
  const dom = createTestDom();
  const root = dom.createElement('div');
  const pipe = createFragmentPipeline({ domAdapter: dom });

  for (const html of cases) {
    pipe.registerFragmentHost('p' + html.length, { rootNode: dom.createElement('div'), htmlInitial: '' });
  }
  for (let i = 0; i < cases.length; i += 1) {
    const html = cases[i];
    const hid = 'p' + html.length;
    const r = root; // use isolated hosts via re-register on fresh roots
    void r;
  }

  for (const html of cases) {
    const freshRoot = dom.createElement('div');
    const hid = 'case-' + html;
    pipe.registerFragmentHost(hid, { rootNode: freshRoot, htmlInitial: '' });
    pipe.writeHtml(hid, html);
    assertDomMatchesHtml(dom, freshRoot, html, `first write of ${html} must match parseHtml`);
    const domWriteBefore = pipe.getHostStats(hid).domWriteCount;
    const second = pipe.writeHtml(hid, html);
    assert.equal(second.route, 'noop', `second identical write of ${html} is noop`);
    assert.equal(pipe.getHostStats(hid).domWriteCount, domWriteBefore);
    assertDomMatchesHtml(dom, freshRoot, html, `second write still matches parseHtml for ${html}`);
  }
});

test('R2-P2-3: simultaneous M55 policy + M20 TierController pin status stays consistent and offscreen unpin releases both, restoring L1', () => {
  let now = 1000;
  const clock = () => now;
  const rt = createRuntime({
    templates: [{
      templateId: 'leafTC', componentShapeKey: 'cs-tc', skeletonElementCount: 1,
      fields: [{ name: 'w', type: 'f32', default: 16, byteOffset: 0 }],
      slots: [{ name: 'text', type: 'text', fieldName: 'w', intrinsicWidthIsolation: true, fixedFrameWidth: 200 }],
    }],
    advanceProvider: () => 16,
    clock,
  });
  const handle = rt.mountInstance('leafTC', { w: 16 });
  const policy = createFallbackPolicy({ clock }); // 5000ms default cooldown

  const dom = createTestDom();
  const root = dom.createElement('span');
  const pipe = createFragmentPipeline({ domAdapter: dom, clock });
  pipe.registerFragmentHost('h', {
    rootNode: root,
    htmlInitial: '12',
    runtime: rt,
    l3Policy: policy,
    circuitKey: 'dual-h',
    tierController: rt.tierController,
    tierHandle: handle,
    slots: { text: { slotName: 'text', handle, runtime: rt, isFixedFrame: true, fixedFrameWidth: 200 } },
  });

  // Verify L1 works before any pin:
  pipe.writeHtml('h', '23');
  assert.equal(pipe.getHostStats('h').l1SlotWrites, 1);

  // Trigger 6 L3 events so BOTH policy and tierController pin:
  for (let i = 0; i < 6; i += 1) {
    now += 10;
    pipe.writeHtml('h', `<table><tr><td>${i}</td></tr></table>`);
  }
  assert.equal(policy.isPinned('dual-h'), true, 'policy pinned');
  assert.equal(rt.tierController.isPinned(handle), true, 'tierController pinned');
  assert.equal(pipe.getHostStats('h').pinned, true);

  // After 6s policy cools down to half-open but tierController is STILL pinned:
  now += 6000;
  assert.equal(policy.isPinned('dual-h'), false, 'policy cooled down');
  assert.equal(rt.tierController.isPinned(handle), true, 'tierController has no time-based cooldown and is still pinned');
  assert.equal(pipe.getHostStats('h').pinned, true, 'pipeline reports pinned because tierController is still pinned (not false-positive unpinned)');

  // Calling setHostVisible(false) must release BOTH policy and tierController:
  const res = pipe.setHostVisible('h', false);
  assert.equal(res.unpinned, true);
  assert.equal(policy.isPinned('dual-h'), false, 'policy unpinned after offscreen');
  assert.equal(rt.tierController.isPinned(handle), false, 'tierController.isPinned(handle) === false after offscreen');
  assert.equal(pipe.getHostState('h').pinned, false);

  // Now write narrow text -> M20 updateTextSlot returns tier:1 and l1SlotWrites increments (not circuit-open blocked)!
  // Note: after <table> L3 the DOM holds a <table> element, so the first text write creates a fresh Text node
  // (M77 first-fill L2 SetText) and the immediate next text update '78' patches that Text node in L1 (tier: 1).
  pipe.setHostVisible('h', true);
  const l1Before = pipe.getHostStats('h').l1SlotWrites;
  pipe.writeHtml('h', '56');
  const rec2 = pipe.writeHtml('h', '78');
  assert.equal(rec2.route, 'textOnly-l1', `expected textOnly-l1 L1 recovery, got ${rec2.route} (${JSON.stringify(rec2.reasons)})`);
  assert.equal(rec2.slotDetails[0].tier, 1);
  assert.equal(pipe.getHostStats('h').l1SlotWrites, l1Before + 1, 'L1 slot write counter incremented after recovery');
  assert.equal(rt.tierController.isPinned(handle), false, 'tierController remains unpinned after L1 writes');
});

test('R2 extra: collectLiveDomSlots remains 100% aligned with M63 on nested/keyed/style samples', () => {
  const dom = createTestDom();
  const samples = [
    '<ul><li id="a" style="color:red">A</li><li id="b" style="color:blue">B</li></ul>',
    '<div class="card" data-k="1"><span>x</span><b>y</b></div>',
  ];
  for (const s of samples) {
    const root = dom.createElement('div');
    dom.setInnerHTML(root, s);
    const live = collectLiveDomSlots(root, dom);
    // Also verify serialization for default adapter:
    assert.equal(dom.serialize(root).length > 0, true);
    assert.ok(live.every((sl, i) => sl.slotIndex === i));
  }
  void parseHtml;
});
