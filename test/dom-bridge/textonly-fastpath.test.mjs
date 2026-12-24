import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  makeInnerHTMLInterceptor,
  describeInnerHTMLInput,
  skeletonFromParts,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { parseTemplate, parseHtml } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import { findTyporaRoot } from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function createMiniDom() {
  const env = {
    domWrites: 0,
    textWrites: 0,
    structuralWrites: 0,
    createTextNodeCalls: 0,
    appendChildCalls: 0,
    removeChildCalls: 0,
  };

  function makeTrackedArray() {
    const raw = [];
    let inSplice = false;
    return new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === 'splice') {
          return (...args) => {
            const start = args[0];
            const dc = args.length === 1 ? Math.max(0, target.length - start) : args[1];
            if (dc > 0 || args.length > 2) {
              env.domWrites += 1;
              env.structuralWrites += 1;
            }
            inSplice = true;
            try {
              return Array.prototype.splice.apply(target, args);
            } finally {
              inSplice = false;
            }
          };
        }
        if (prop === 'push') {
          return (...items) => {
            if (items.length > 0) {
              env.domWrites += 1;
              env.structuralWrites += 1;
            }
            return target.push(...items);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, value, receiver) {
        if (!inSplice && ((prop === 'length' && value < target.length) || /^\d+$/.test(String(prop)))) {
          env.domWrites += 1;
          env.structuralWrites += 1;
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
  }

  function attachTextAccessors(node) {
    let textValue = '';
    node._initText = (v) => { textValue = String(v == null ? '' : v); };
    const setter = (v) => {
      const s = String(v == null ? '' : v);
      if (s !== textValue) {
        textValue = s;
        env.domWrites += 1;
        env.textWrites += 1;
      }
    };
    Object.defineProperties(node, {
      _text: { get: () => textValue, set: setter, configurable: true, enumerable: true },
      data: {
        get: () => (node.nodeType === 3 ? textValue : textValue),
        set: (v) => { if (node.nodeType === 3) setter(v); },
        configurable: true,
      },
      nodeValue: {
        get: () => (node.nodeType === 3 ? textValue : null),
        set: (v) => { if (node.nodeType === 3) setter(v); },
        configurable: true,
      },
      textContent: {
        get: () => {
          if (node.nodeType === 3) return textValue;
          return node._children.filter((c) => !c._pseudo).map((c) => c.textContent).join('');
        },
        set: (v) => {
          for (const c of node._children) c.parentNode = null;
          node._children.length = 0;
          if (node.nodeType === 3) {
            setter(v);
          } else {
            setter('');
            if (String(v) !== '') {
              const tn = makeTextNode(String(v));
              node._children.push(tn);
              tn.parentElement = node;
              tn.parentNode = node;
            }
          }
        },
        configurable: true,
      },
    });
    return setter;
  }

  function baseNode(nodeType, tagName) {
    const node = {
      nodeType,
      tagName,
      nodeName: tagName,
      parentElement: null,
      parentNode: null,
      attrs: {},
      _classes: new Set(),
      _listeners: new Map(),
      ownerDocument: null,
    };
    const kids = makeTrackedArray(node);
    Object.defineProperty(node, '_children', { value: kids, writable: true, enumerable: true });
    Object.defineProperty(node, 'childNodes', {
      get() { return kids.filter((c) => !c._pseudo); },
      configurable: true,
    });
    Object.defineProperty(node, 'children', {
      get() { return kids.filter((c) => c.nodeType === 1 && !c._pseudo); },
      configurable: true,
    });
    attachTextAccessors(node);
    node.appendChild = (child) => {
      env.appendChildCalls += 1;
      if (child.parentNode) child.parentNode.removeChild(child);
      kids.push(child);
      child.parentElement = node;
      child.parentNode = node;
      return child;
    };
    node.removeChild = (child) => {
      const idx = kids.indexOf(child);
      if (idx !== -1) {
        env.removeChildCalls += 1;
        kids.splice(idx, 1);
      }
      child.parentElement = null;
      child.parentNode = null;
      return child;
    };
    return node;
  }

  function makeElement(tag) {
    return baseNode(1, String(tag).toUpperCase());
  }

  function makeTextNode(text) {
    const n = baseNode(3, '#text');
    env.createTextNodeCalls += 1;
    n._initText(text);
    return n;
  }

  function referenceInnerHTML(el, html) {
    const parsed = parseHtml(String(html == null ? '' : html));
    const build = (vn) => {
      if (vn.type === 'text') {
        const t = makeTextNode('');
        t._text = vn.text;
        return t;
      }
      const e = makeElement(vn.tag);
      for (const [k, v] of Object.entries(vn.attrs || {})) e.attrs[k] = String(v);
      for (const cls of vn.classes || []) e._classes.add(cls);
      for (const vc of vn.children || []) e.appendChild(build(vc));
      return e;
    };
    for (const c of el._children.slice()) el.removeChild(c);
    for (const vc of parsed.children) el.appendChild(build(vc));
  }

  function shapeOf(node) {
    if (node.nodeType === 3) return { type: 'text', text: node._text };
    return {
      type: 'element',
      tag: node.tagName,
      children: node._children.filter((c) => !c._pseudo).map(shapeOf),
    };
  }

  return { makeElement, makeTextNode, referenceInnerHTML, shapeOf, env };
}

function linkInitial(parent, child) {
  parent._children.push(child);
  child.parentElement = parent;
  child.parentNode = parent;
  return child;
}

function makeCountingBridge(overrides = {}) {
  const counters = { reconcile: 0, parseTemplate: 0, registryLookup: 0 };
  const registry = overrides.templateRegistry || {
    lookup: (meta) => {
      counters.registryLookup += 1;
      return overrides.template || null;
    },
  };
  const userReconcile = overrides.reconcileFn || (() => ({ ops: [], fullReplace: false }));
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: (oldTree, tpl, slotData, ctx) => {
      counters.reconcile += 1;
      return userReconcile(oldTree, tpl, slotData, ctx);
    },
    ...(overrides.options || {}),
  });
  return { bridge, counters };
}

test('textonly-fastpath: describeInnerHTMLInput classifies strict emptyClear, textOnly, entity/HTML boundaries while preserving legacy keys', () => {
  const t1 = describeInnerHTMLInput('开');
  assert.equal(t1.kind, 'textOnly');
  assert.equal(t1.handled, true);
  assert.equal(t1.shortCircuited, true);
  assert.equal(t1.text, '开');
  assert.equal(t1.value, '开');
  assert.equal(t1.pureStaticString, true, 'legacy pureStaticString preserved');
  assert.equal(t1.skeleton, '开', 'legacy skeleton field preserved');
  assert.equal(typeof t1.slotData, 'object');
  assert.equal(t1.mode, 0);

  const ws = describeInnerHTMLInput('   ');
  assert.equal(ws.kind, 'textOnly', 'pure spaces stay textOnly, never emptyClear');
  assert.equal(ws.handled, true);
  assert.equal(ws.text, '   ');

  const wsTab = describeInnerHTMLInput('\t  ');
  assert.equal(wsTab.kind, 'textOnly');
  assert.equal(wsTab.text, '\t  ');

  const ec = describeInnerHTMLInput('');
  assert.equal(ec.kind, 'emptyClear');
  assert.equal(ec.handled, true);
  assert.equal(ec.shortCircuited, true);
  assert.equal(ec.text, '');
  assert.equal(ec.pureStaticString, true);
  assert.equal(ec.skeleton, '');

  for (const s of ['<b>x</b>', 'a < b', '&amp;', '&lt;', '&gt;', 'A & B', '100%&20']) {
    const d = describeInnerHTMLInput(s);
    assert.equal(d.handled, false, `${JSON.stringify(s)} must not be pre-shortcircuited`);
    assert.notEqual(d.kind, 'textOnly');
    assert.notEqual(d.kind, 'emptyClear');
    assert.equal(d.pureStaticString, true);
    assert.equal(d.skeleton, s);
  }

  const trustedAmp = describeInnerHTMLInput('A & B', undefined, { trustedPlainText: true });
  assert.equal(trustedAmp.kind, 'textOnly');
  assert.equal(trustedAmp.handled, true);
  assert.equal(trustedAmp.text, 'A & B');

  const trustedDecodedAmp = describeInnerHTMLInput('&amp;', undefined, { trustedPlainText: true });
  assert.equal(trustedDecodedAmp.kind, 'textOnly');
  assert.equal(trustedDecodedAmp.text, '&amp;', 'trustedPlainText declares & already decoded so text stays literal');

  const trustedLtStillBlocked = describeInnerHTMLInput('<b>x</b>', undefined, { trustedPlainText: true });
  assert.equal(trustedLtStillBlocked.handled, false, 'trustedPlainText never relaxes `<` tag check');

  const crlf = describeInnerHTMLInput('line1\r\nline2\rend');
  assert.equal(crlf.kind, 'textOnly');
  assert.equal(crlf.text, 'line1\nline2\nend', 'HTML input stream CR normalization');

  const nonInner = describeInnerHTMLInput('plain', undefined, { mode: 'beforeend' });
  assert.equal(nonInner.handled, false, 'insertAdjacentHTML beforeend appends and must not replace text via innerHTML fast path');

  const nonStrNull = describeInnerHTMLInput(null);
  assert.equal(nonStrNull.handled, false);
  assert.equal(nonStrNull.pureStaticString, true);
  assert.equal(nonStrNull.skeleton, '');

  const parts = describeInnerHTMLInput(['<b>', '</b>'], ['hi']);
  assert.equal(parts.handled, undefined);
  assert.equal(parts.pureStaticString, undefined);
  assert.equal(parts.skeleton, skeletonFromParts(['<b>', '</b>']));

  const skelObj = describeInnerHTMLInput({ skeleton: 'sk-1', slotData: { a: 1 } });
  assert.equal(skelObj.skeleton, 'sk-1');
  assert.equal(skelObj.handled, undefined);
});

test('textonly-fastpath: ① plain text and repeated same-value writes bypass parser/planner, preserve Text identity, and write 0 DOM ops on same value', () => {
  const mini = createMiniDom();
  const host = mini.makeElement('button');
  const span = mini.makeElement('span');
  linkInitial(span, mini.makeTextNode('old'));
  linkInitial(host, span);

  let reconcileCalls = 0;
  let parseTemplateSpyCalls = 0;
  const countedParseTemplate = (src) => {
    parseTemplateSpyCalls += 1;
    return parseTemplate(src);
  };
  const fakeTemplate = { fastEligible: true, skeletonFingerprint: '开' };
  const { bridge, counters } = makeCountingBridge({
    template: fakeTemplate,
    reconcileFn: (_old, _tpl, _sd) => {
      reconcileCalls += 1;
      return { ops: [] };
    },
    options: {
      parseTemplate: countedParseTemplate,
      adapter: {
        createTextNode: (text) => mini.makeTextNode(text),
      },
    },
  });
  assert.equal(countedParseTemplate('<i>x</i>').isParsedTemplate, true);
  parseTemplateSpyCalls = 0;

  const writesBefore = mini.env.domWrites;
  const r1 = bridge(host, '开');
  assert.equal(r1.handled, true);
  assert.equal(r1.shortCircuited, true);
  assert.equal(r1.kind, 'textOnly');
  assert.equal(r1.parseTemplateCalls, 0);
  assert.equal(r1.planReconcileCalls, 0);
  assert.equal(r1.ops.length, 0);
  assert.equal(r1.opCount, 0);
  assert.equal(mini.env.domWrites - writesBefore, r1.domWriteCount, 'reported domWriteCount equals actual DOM mutations');
  assert.equal(r1.domWriteCount > 0, true);
  assert.equal(host.childNodes.length, 1);
  const textNode = host.childNodes[0];
  assert.equal(textNode.nodeType, 3);
  assert.equal(textNode.data, '开');
  assert.equal(textNode.nodeValue, '开');
  assert.equal(textNode._text, '开');
  assert.equal(textNode.parentNode, host);
  assert.equal(span.parentNode, null, 'old element child detached');

  const writesAfter1 = mini.env.domWrites;
  const r2 = bridge(host, '开');
  assert.equal(r2.kind, 'textOnly');
  assert.equal(r2.noop, true);
  assert.equal(r2.sameValueNoop, true);
  assert.equal(r2.domWriteCount, 0);
  assert.equal(mini.env.domWrites, writesAfter1, 'same-value write produces 0 DOM writes');
  assert.equal(host.childNodes[0], textNode, 'Text node object identity retained on noop');

  const writesBefore3 = mini.env.domWrites;
  const r3 = bridge(host, '关');
  assert.equal(r3.domWriteCount, 1);
  assert.equal(mini.env.domWrites - writesBefore3, 1, 'exactly one text write on real text change');
  assert.equal(host.childNodes[0], textNode, 'Text node object identity retained on value update');
  assert.equal(textNode._text, '关');
  assert.equal(textNode.data, '关');
  assert.equal(host.textContent, '关');

  assert.equal(counters.reconcile, 0, 'reconcileFn never called');
  assert.equal(reconcileCalls, 0);
  assert.equal(counters.parseTemplate, 0);
  assert.equal(counters.registryLookup, 0, 'template registry lookup skipped for plain text');
  assert.equal(parseTemplateSpyCalls, 0);
  assert.equal(bridge.fastPathStats.parseTemplateCalls, 0);
  assert.equal(bridge.fastPathStats.planReconcileCalls, 0);
  assert.equal(bridge.fastPathStats.textOnly, 3);
  assert.equal(bridge.fastPathStats.noop, 1);

  const c = bridge.createCoalescer();
  c.write(host, '暂存');
  assert.equal(textNode.data, '关', 'coalescer defers until flush');
  c.flush(host);
  assert.equal(textNode.data, '暂存');
  assert.equal(host.childNodes[0], textNode, 'coalesced flush also goes through textOnly fast path');
  assert.equal(bridge.fastPathStats.planReconcileCalls, 0);
});

test('textonly-fastpath: ② emptyClear strict "" clears children with noop on second "", while "   " stays a Text node with spaces', () => {
  const mini = createMiniDom();
  const host = mini.makeElement('div');
  const s1 = mini.makeElement('span');
  linkInitial(s1, mini.makeTextNode('a'));
  const s2 = mini.makeElement('b');
  linkInitial(host, s1);
  linkInitial(host, s2);
  linkInitial(host, mini.makeTextNode('tail'));

  const notifications = [];
  const { bridge, counters } = makeCountingBridge({
    options: {
      adapter: {
        createTextNode: (t) => mini.makeTextNode(t),
        pushTreeMutation: (kind, target, details) => notifications.push({ kind, target, details }),
        markParentDirty: () => {},
      },
    },
  });

  const w0 = mini.env.domWrites;
  const r1 = bridge(host, '');
  assert.equal(r1.handled, true);
  assert.equal(r1.kind, 'emptyClear');
  assert.equal(r1.shortCircuited, true);
  assert.equal(r1.text, '');
  assert.equal(host.childNodes.length, 0);
  assert.equal(host._children.length, 0);
  assert.equal(host.textContent, '');
  assert.equal(s1.parentNode, null);
  assert.equal(s2.parentNode, null);
  assert.equal(mini.env.domWrites - w0, r1.domWriteCount);
  assert.equal(r1.domWriteCount > 0, true);

  const w1 = mini.env.domWrites;
  const recBefore2 = notifications.length;
  const r2 = bridge(host, '');
  assert.equal(r2.kind, 'emptyClear');
  assert.equal(r2.domWriteCount, 0);
  assert.equal(mini.env.domWrites, w1, 'second emptyClear on already-empty host performs 0 DOM writes');
  assert.equal(r2.noop, true);
  assert.equal(r2.sameRenderedSuppressed, true);
  assert.equal(notifications.length, recBefore2, 'noop emits 0 observer records');

  const r3 = bridge(host, '   ');
  assert.equal(r3.kind, 'textOnly', "'   ' must NOT take emptyClear");
  assert.equal(r3.text, '   ');
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.childNodes[0].nodeType, 3);
  assert.equal(host.childNodes[0].data, '   ');
  assert.equal(host.textContent, '   ');

  const spacesTextNode = host.childNodes[0];
  const w3 = mini.env.domWrites;
  const r4 = bridge(host, '   ');
  assert.equal(r4.kind, 'textOnly');
  assert.equal(r4.domWriteCount, 0);
  assert.equal(mini.env.domWrites, w3);
  assert.equal(host.childNodes[0], spacesTextNode);

  const r5 = bridge(host, '');
  assert.equal(r5.kind, 'emptyClear');
  assert.equal(host.childNodes.length, 0);
  assert.equal(spacesTextNode.parentNode, null);

  assert.equal(counters.reconcile, 0);
});

test('textonly-fastpath: ③ inputs with <b>, &amp;, &lt; skip textOnly and produce entity-decoded results matching HTML fragment reference', () => {
  const cases = [
    '<b>bold</b>',
    '&amp;',
    '&lt;',
    '&amp;lt;',
    'A &amp; B &lt;tag&gt;',
    '起始等级 <b>3</b>',
    '100% &amp; rising',
  ];

  for (const html of cases) {
    const mini = createMiniDom();
    const host = mini.makeElement('div');
    const refHost = mini.makeElement('div');
    mini.referenceInnerHTML(refHost, html);

    let parseTemplateCalls = 0;
    let planReconcileCalls = 0;
    const countedParseTemplate = (src) => {
      parseTemplateCalls += 1;
      return parseTemplate(src);
    };
    const cachedParsed = countedParseTemplate(html);
    assert.equal(parseTemplateCalls, 1);

    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: { lookup: () => cachedParsed },
      reconcileFn: (oldTree, t, sd) => {
        planReconcileCalls += 1;
        return planReconcile(oldTree, t, sd);
      },
      reconcileWorksOnVirtual: true,
      adapter: {
        createTextNode: (text) => mini.makeTextNode(text),
        nodeFactory: (spec) => {
          if (spec.nodeType === 3 || spec.tag === '#text') return mini.makeTextNode(spec.text || '');
          const el = mini.makeElement(spec.tag || spec.tagName);
          for (const [k, v] of Object.entries(spec.attrs || {})) el.attrs[k] = v;
          for (const c of spec.classes ? spec.classes.split(/\s+/).filter(Boolean) : []) el._classes.add(c);
          return el;
        },
        markDirtyAggregate: () => {},
      },
    });

    parseTemplateCalls = 0;
    const res = bridge(host, html);
    assert.equal(res.shortCircuited === true, false, `${html} must not short-circuit as plain text`);
    assert.notEqual(res.kind, 'textOnly');
    assert.notEqual(res.kind, 'emptyClear');
    assert.equal(res.handled, true, `${html} template is registered so reconcile path handles it`);
    assert.ok(planReconcileCalls > 0, `${html} goes through planReconcile path (planReconcileCalls=${planReconcileCalls})`);
    assert.equal(res.planReconcileCalls, planReconcileCalls, 'res.planReconcileCalls reports actual planner invocations');
    assert.equal(parseTemplateCalls, 0, 'pre-parsed template needs no re-parse');
    assert.deepEqual(mini.shapeOf(host), mini.shapeOf(refHost), `${html} DOM shape matches reference innerHTML parser`);
    assert.equal(host.textContent, refHost.textContent, `${html} decoded textContent matches Chrome entity semantics`);
  }

  for (const html of ['&amp;', '&lt;', '<b>fresh-parse</b>']) {
    const mini = createMiniDom();
    const host = mini.makeElement('div');
    const refHost = mini.makeElement('div');
    mini.referenceInnerHTML(refHost, html);
    let realParseTemplateCalls = 0;
    const countedParseTemplate = (src) => { realParseTemplateCalls += 1; return parseTemplate(src); };
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: { lookup: (meta) => countedParseTemplate(meta.skeletonFingerprint) },
      reconcileFn: (oldTree, t, sd) => planReconcile(oldTree, t, sd),
      reconcileWorksOnVirtual: true,
      adapter: {
        createTextNode: (text) => mini.makeTextNode(text),
        nodeFactory: (spec) => {
          if (spec.nodeType === 3 || spec.tag === '#text') return mini.makeTextNode(spec.text || '');
          const el = mini.makeElement(spec.tag || spec.tagName);
          for (const c of spec.class ? spec.class.split(/\s+/).filter(Boolean) : []) el._classes.add(c);
          return el;
        },
        markDirtyAggregate: () => {},
      },
    });
    const res = bridge(host, html);
    assert.equal(res.handled, true);
    assert.equal(realParseTemplateCalls, 1, 'non-plain input actually invokes HTML parseTemplate');
    assert.equal(res.planReconcileCalls > 0, true);
    assert.deepEqual(mini.shapeOf(host), mini.shapeOf(refHost), `${html} DOM matches parseHtml reference after real parseTemplate + planReconcile`);
    assert.equal(host.textContent, refHost.textContent);
    if (html === '&amp;') assert.equal(host.textContent, '&');
    if (html === '&lt;') assert.equal(host.textContent, '<');
  }

  assert.equal(parseHtml('&amp;').children[0].text, '&');
  assert.equal(parseHtml('&lt;').children[0].text, '<');

  for (const html of ['&amp;', '&lt;', '<b>unregistered</b>']) {
    const mini = createMiniDom();
    const host = mini.makeElement('div');
    const refHost = mini.makeElement('div');
    mini.referenceInnerHTML(refHost, html);
    const { bridge, counters } = makeCountingBridge({ template: null });
    const res = bridge(host, html);
    assert.equal(res.handled, false, 'unregistered template returns handled:false so host native parseFragment fallback runs');
    assert.equal(res.fallback, 'parseFragment');
    assert.equal(counters.reconcile, 0);
    mini.referenceInnerHTML(host, html);
    assert.deepEqual(mini.shapeOf(host), mini.shapeOf(refHost));
    if (html === '&amp;') assert.equal(host.textContent, '&');
    if (html === '&lt;') assert.equal(host.textContent, '<');
  }
});

test('textonly-fastpath: ④ host with multiple element children converges to a single Text node without parser or planner', () => {
  const mini = createMiniDom();
  const host = mini.makeElement('ul');
  const old = [];
  for (const label of ['第一', '第二']) {
    const li = mini.makeElement('li');
    linkInitial(li, mini.makeTextNode(label));
    linkInitial(host, li);
    old.push(li);
  }
  const t3 = mini.makeTextNode('尾');
  linkInitial(host, t3);
  old.push(t3);

  const { bridge, counters } = makeCountingBridge({
    options: { adapter: { createTextNode: (t) => mini.makeTextNode(t), markParentDirty: () => {} } },
  });
  const res = bridge(host, '单人');
  assert.equal(res.handled, true);
  assert.equal(res.kind, 'textOnly');
  assert.equal(res.shortCircuited, true);
  assert.equal(res.structureChanged, true);
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.children.length, 0, 'zero element children remain');
  assert.equal(host.childNodes[0].nodeType, 3);
  assert.equal(host.childNodes[0].data, '单人');
  assert.equal(host.textContent, '单人');
  for (const n of old) assert.equal(n.parentNode, null, 'all previous children detached');
  assert.equal(counters.reconcile, 0);
  assert.equal(counters.registryLookup, 0);
});

test('textonly-fastpath: ⑤ L1 fixed-width admission triggers onTextSlotPatch without layout delta; otherwise L2 SetText notification', () => {
  function setup() {
    const mini = createMiniDom();
    const host = mini.makeElement('div');
    const tn = mini.makeTextNode('3');
    linkInitial(host, tn);
    const calls = { l1: [], l2: [], dirtyParent: 0, dirtyAggregate: 0, layoutDelta: 0 };
    const adapter = {
      createTextNode: (t) => mini.makeTextNode(t),
      onTextSlotPatch: (el, patch) => { calls.l1.push({ el, patch }); },
      onL2SetText: (el, info) => { calls.l2.push({ el, info }); },
      markParentDirty: () => { calls.dirtyParent += 1; },
      markDirtyAggregate: () => { calls.dirtyAggregate += 1; },
      onLayoutDelta: () => { calls.layoutDelta += 1; },
    };
    return { mini, host, tn, calls, adapter };
  }

  {
    const { mini, host, tn, calls, adapter } = setup();
    const { bridge } = makeCountingBridge({ options: { adapter } });
    const res = bridge(host, '5', undefined, { canUseL1Text: (ctx) => ctx.text === '5' });
    assert.equal(res.kind, 'textOnly');
    assert.equal(res.tier, 1);
    assert.equal(res.path, 'L1TextSlot');
    assert.equal(res.l1TextSlotPatched, true);
    assert.equal(res.layoutDeltaSkipped, true);
    assert.equal(res.layoutDeltaCalls, 0);
    assert.equal(res.kernelStepCalls, 0);
    assert.equal(res.dirtyMarks, 0);
    assert.equal(calls.l1.length, 1);
    assert.equal(calls.l1[0].el, host);
    assert.equal(calls.l1[0].patch.text, '5');
    assert.equal(calls.l1[0].patch.tier, 1);
    assert.equal(calls.l1[0].patch.op, 'TextSlotPatch');
    assert.equal(calls.l1[0].patch.kernelStepCalls, 0);
    assert.equal(calls.l2.length, 0, 'L2 SetText callback not invoked when L1 patch accepted');
    assert.equal(calls.dirtyParent, 0, 'L1 fixed-width path does not trigger layout dirty on parent');
    assert.equal(calls.dirtyAggregate, 0, 'L1 fixed-width path does not trigger markDirtyAggregate (layout)');
    assert.equal(calls.layoutDelta, 0);
    assert.equal(host.childNodes[0], tn);
    assert.equal(tn._text, '5');

    const wBefore = mini.env.domWrites;
    const resSame = bridge(host, '5', undefined, { canUseL1Text: true });
    assert.equal(resSame.noop, true);
    assert.equal(resSame.domWriteCount, 0);
    assert.equal(mini.env.domWrites, wBefore);
    assert.equal(calls.l1.length, 1, 'same-value write does not re-invoke L1 slot patch');
  }

  {
    const { host, calls, adapter } = setup();
    const { bridge } = makeCountingBridge({ options: { adapter } });
    const res = bridge(host, '8', undefined, { canUseL1Text: () => false });
    assert.equal(res.kind, 'textOnly');
    assert.equal(res.tier, 2);
    assert.equal(res.path, 'L2SetText');
    assert.equal(res.l1TextSlotPatched, false);
    assert.equal(res.layoutDeltaSkipped, false);
    assert.equal(calls.l1.length, 0, 'L1 hook not called when canUseL1Text is false');
    assert.equal(calls.l2.length, 1, 'L2 SetText callback called once');
    assert.equal(calls.l2[0].info.op, 'SetText');
    assert.equal(calls.l2[0].info.tier, 2);
    assert.equal(calls.l2[0].info.text, '8');
    assert.equal(calls.l2[0].info.previousText, '3');
  }

  {
    const { host, calls, adapter } = setup();
    const { bridge } = makeCountingBridge({ options: { adapter } });
    const res = bridge(host, '9', undefined, { canUseL1Text: true });
    assert.equal(res.tier, 1, 'canUseL1Text boolean true is honored');
    assert.equal(calls.l1.length, 1);
    assert.equal(calls.l2.length, 0);
  }

  {
    const { host, calls, adapter } = setup();
    adapter.onTextSlotPatch = (el, patch) => {
      calls.l1.push({ el, patch });
      return { tier: 2, reason: 'width-changed' };
    };
    const { bridge } = makeCountingBridge({ options: { adapter } });
    const res = bridge(host, '12345', undefined, { canUseL1Text: () => true });
    assert.equal(calls.l1.length, 1, 'hook consulted');
    assert.equal(res.tier, 2, 'hook declining L1 (tier:2) falls back to L2');
    assert.equal(res.layoutDeltaSkipped, false);
    assert.equal(calls.l2.length, 1);
  }

  {
    const { host, calls, adapter } = setup();
    const { bridge } = makeCountingBridge({ options: { adapter } });
    const res = bridge(host, '', undefined, { canUseL1Text: true });
    assert.equal(res.kind, 'emptyClear');
    assert.equal(calls.l1.length, 0, 'empty text update never enters L1 text slot hook');
  }

  {
    const { host, calls, adapter } = setup();
    const el = miniSpan(host);
    host._children.length = 0;
    linkInitial(host, el);
    const { bridge } = makeCountingBridge({ options: { adapter } });
    const res = bridge(host, '新开', undefined, { canUseL1Text: true });
    assert.equal(res.kind, 'textOnly');
    assert.equal(res.structureChanged, true);
    assert.equal(calls.l1.length, 0, 'structure-changing replacement does not claim L1 fixed-box admission');
    assert.equal(calls.l2.length, 1);
  }

  function miniSpan(h) {
    const s = { nodeType: 1, tagName: 'SPAN', _children: [], parentElement: null, parentNode: null, attrs: {} };
    s._text = '';
    return s;
  }
});

test('textonly-fastpath: textOnly in-place patch emits text record and never structure/rebuild (05 §8.2 / §4.6)', () => {
  const mini = createMiniDom();
  const host = mini.makeElement('button');
  const tn = mini.makeTextNode('旧');
  linkInitial(host, tn);

  const pushed = [];
  const { bridge } = makeCountingBridge({
    options: {
      adapter: {
        pushTreeMutation: (kind, target, details) => pushed.push({ kind, target, details }),
        markParentDirty: () => {},
      },
    },
  });

  const r1 = bridge(host, '新');
  assert.equal(r1.shortCircuited, true);
  assert.equal(host.childNodes[0], tn);
  const textRecords = pushed.filter((p) => p.kind === 'text');
  const rebuildRecords = pushed.filter((p) => p.kind === 'structure');
  assert.ok(textRecords.length >= 1, 'pure text patch emits kind:text record');
  assert.equal(rebuildRecords.length, 0, 'pure text patch never emits structure/rebuild record');
});

test('textonly-fastpath: ⑥ replay M0b unparseable innerHTML traces from runtime-boxhead.json and runtime-clash-royale.json (read-only)', (t) => {
  const loadReport = (name) => {
    const p = path.join(TEST_DIR, '..', '..', 'reports', 'm0b', name);
    assert.equal(fs.existsSync(p), true, `${name} must exist`);
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  };

  const box = loadReport('runtime-boxhead.json');
  assert.equal(box.runtimeCapture.counters.innerHTML.calls, 134);
  assert.equal(box.attribution.totals.parseableWrites, 54);
  assert.equal(box.attribution.totals.unparseableWrites, 80);
  assert.equal(box.attribution.unparseableByReason.textOnly, 70);
  assert.equal(box.attribution.unparseableByReason.emptyClear, 10);

  const clash = loadReport('runtime-clash-royale.json');
  assert.equal(clash.runtimeCapture.counters.innerHTML.calls, 364);
  assert.equal(clash.attribution.totals.parseableWrites, 329);
  assert.equal(clash.attribution.totals.unparseableWrites, 35);
  assert.equal(clash.attribution.unparseableByReason.emptyClear, 35);
  assert.equal(clash.attribution.unparseableByReason.textOnly, 0);

  const replayTrace = (report, expectedTextOnly, expectedEmptyClear) => {
    const samplesBySeq = new Map(report.runtimeCapture.markupSamples.map((s) => [s.seq, s]));
    const unparseable = report.attribution.recordAttribution
      .filter((r) => r.status === 'unparseable' && r.kind === 'innerHTML')
      .sort((a, b) => a.seq - b.seq);

    assert.equal(unparseable.length, expectedTextOnly + expectedEmptyClear);

    const mini = createMiniDom();
    const hosts = new Map();
    const getHost = (key) => {
      if (!hosts.has(key)) {
        const h = mini.makeElement('div');
        linkInitial(h, mini.makeTextNode('初始文本'));
        const sp = mini.makeElement('span');
        linkInitial(sp, mini.makeTextNode('子项'));
        linkInitial(h, sp);
        hosts.set(key, h);
      }
      return hosts.get(key);
    };

    const counters = { reconcile: 0, parseTemplate: 0 };
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: {
        lookup: () => {
          throw new Error('template registry lookup must not run for unparseable M0b textOnly/emptyClear writes');
        },
      },
      reconcileFn: () => {
        counters.reconcile += 1;
        throw new Error('planReconcile must never run for M0b textOnly/emptyClear writes');
      },
      adapter: {
        createTextNode: (text) => mini.makeTextNode(text),
        markDirtyAggregate: () => {},
      },
    });

    const lastByTarget = new Map();
    let covered = 0;
    let textOnlyCount = 0;
    let emptyClearCount = 0;
    let noopWrites = 0;

    for (const rec of unparseable) {
      const sample = samplesBySeq.get(rec.seq);
      assert.ok(sample, `sample for seq=${rec.seq} exists in markupSamples`);
      assert.equal(sample.truncated, false);
      assert.equal(sample.textOmitted, false);
      const str = sample.text;
      assert.equal(typeof str, 'string');
      assert.equal(str.length, sample.len);

      const expectedKind = str === '' ? 'emptyClear' : 'textOnly';
      assert.equal(rec.reason, expectedKind, `report reason (${rec.reason}) matches strict rule for seq=${rec.seq}`);

      const host = getHost(rec.targetKey);
      const res = bridge(host, str, undefined, { canUseL1Text: true });
      assert.equal(res.handled, true);
      assert.equal(res.shortCircuited, true);
      assert.equal(res.kind, expectedKind);
      assert.equal(res.parseTemplateCalls, 0);
      assert.equal(res.planReconcileCalls, 0);
      covered += 1;
      if (res.kind === 'textOnly') textOnlyCount += 1;
      else emptyClearCount += 1;
      if (res.noop) noopWrites += 1;

      if (expectedKind === 'emptyClear') {
        assert.equal(host.childNodes.length, 0, 'after emptyClear target has no child nodes');
        lastByTarget.set(rec.targetKey, '');
      } else {
        assert.equal(host.childNodes.length, 1, 'after textOnly target has exactly one child');
        assert.equal(host.childNodes[0].nodeType, 3);
        assert.equal(host.childNodes[0].data, str);
        lastByTarget.set(rec.targetKey, str);
      }
    }

    assert.equal(covered, report.attribution.totals.unparseableWrites);
    assert.equal(textOnlyCount, expectedTextOnly);
    assert.equal(emptyClearCount, expectedEmptyClear);
    assert.equal(counters.reconcile, 0);
    assert.equal(bridge.fastPathStats.parseTemplateCalls, 0);
    assert.equal(bridge.fastPathStats.planReconcileCalls, 0);
    assert.equal(bridge.fastPathStats.textOnly, expectedTextOnly);
    assert.equal(bridge.fastPathStats.emptyClear, expectedEmptyClear);
    assert.equal(bridge.fastPathStats.fastPathWrites, covered);

    for (const [key, expectedText] of lastByTarget) {
      assert.equal(hosts.get(key).textContent, expectedText, `final textContent for target ${key}`);
    }
    return {
      covered,
      textOnly: textOnlyCount,
      emptyClear: emptyClearCount,
      noopWrites,
      parseTemplateCalls: bridge.fastPathStats.parseTemplateCalls,
      planReconcileCalls: bridge.fastPathStats.planReconcileCalls,
    };
  };

  const boxSummary = replayTrace(box, 70, 10);
  const clashSummary = replayTrace(clash, 0, 35);

  assert.equal(boxSummary.covered, 80);
  assert.equal(clashSummary.covered, 35);

  t.diagnostic(`M0b replay coverage: boxhead ${boxSummary.covered}/80 unparseable (textOnly=${boxSummary.textOnly}, emptyClear=${boxSummary.emptyClear}, same-value/empty noop=${boxSummary.noopWrites}), clash-royale ${clashSummary.covered}/35 unparseable (textOnly=${clashSummary.textOnly}, emptyClear=${clashSummary.emptyClear}, noop=${clashSummary.noopWrites}), total covered=${boxSummary.covered + clashSummary.covered}, parseTemplate=${boxSummary.parseTemplateCalls + clashSummary.parseTemplateCalls}, planReconcile=${boxSummary.planReconcileCalls + clashSummary.planReconcileCalls}`);
});

test('textonly-fastpath: real typora tree.js UINode integration (pure Node import, no browser)', async (t) => {
  const typoraRoot = findTyporaRoot();
  if (!typoraRoot) {
    t.skip('typora-wt-audit baseline checkout not present');
    return;
  }
  const mod = await import(pathToFileURL(path.join(typoraRoot, 'compat/src/ui/tree.js')).href);
  const { UINode, TreeMutationObserver } = mod;
  assert.equal(typeof UINode, 'function');

  const root = new UINode('div');
  const host = new UINode('button');
  root.appendChild(host);
  host._text = '';
  const span = new UINode('span');
  span._text = '';
  host.appendChild(span);
  TreeMutationObserver.reset();
  TreeMutationObserver.takeInvalidations(root);
  host.dirty.layout = false;
  host.dirty.paint = false;

  const recordTextCalls = [];
  const { bridge, counters } = makeCountingBridge({
    options: {
      adapter: {
        UINodeClass: UINode,
        suspend: (fn) => fn(),
        recordTextOnly: (el, info) => { recordTextCalls.push({ el, info }); },
        markParentDirty: (el) => { el.dirty.layout = true; el.dirty.paint = true; },
      },
    },
  });

  const rReplace = bridge(host, '开');
  assert.equal(rReplace.kind, 'textOnly');
  assert.equal(rReplace.handled, true);
  assert.equal(rReplace.structureChanged, true, 'replacing SPAN child with Text is structural');
  assert.equal(host.textContent, '开');
  assert.equal(host._children.length, 1);
  const textNode = host._children[0];
  assert.equal(textNode.nodeType, 3);

  const r1 = bridge(host, '开二');
  assert.equal(r1.kind, 'textOnly');
  assert.equal(r1.handled, true);
  assert.equal(r1.structureChanged, false, 'single Text child patch is non-structural');
  assert.equal(host.textContent, '开二');
  assert.equal(recordTextCalls.at(-1).info.structureChanged, false, 'recordTextOnly reports structureChanged=false for in-place text patch');
  assert.equal(recordTextCalls.at(-1).info.textChanged, true);

  const r2 = bridge(host, '关');
  assert.equal(r2.kind, 'textOnly');
  assert.equal(r2.domWriteCount, 1);
  assert.equal(host._children[0], textNode, 'real UINode Text node identity preserved');
  assert.equal(host.textContent, '关');

  const rSame = bridge(host, '关');
  assert.equal(rSame.noop, true);
  assert.equal(rSame.domWriteCount, 0);
  assert.equal(host._children[0], textNode);

  const rClear = bridge(host, '');
  assert.equal(rClear.kind, 'emptyClear');
  assert.equal(host._children.length, 0);
  assert.equal(textNode.parentElement, null);
  assert.equal(textNode.parentNode, null);
  assert.equal(host.textContent, '');

  const rClear2 = bridge(host, '');
  assert.equal(rClear2.noop, true);
  assert.equal(rClear2.domWriteCount, 0);

  assert.equal(counters.reconcile, 0);
  void TreeMutationObserver;
});

test('textonly-fastpath: switching between structured template, plain text and emptyClear converges cleanly without stale state', () => {
  const mini = createMiniDom();
  const host = mini.makeElement('div');
  const tpl = parseTemplate('<p class="lbl">${text}</p>');
  let reconcileCalls = 0;
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: (oldTree, t, sd) => {
      reconcileCalls += 1;
      return planReconcile(oldTree, t, sd);
    },
    reconcileWorksOnVirtual: true,
    adapter: {
      createTextNode: (t) => mini.makeTextNode(t),
      nodeFactory: (spec) => {
        if (spec.nodeType === 3 || spec.tag === '#text') return mini.makeTextNode(spec.text || '');
        const el = mini.makeElement(spec.tag || spec.tagName);
        for (const c of spec.class ? spec.class.split(/\s+/).filter(Boolean) : []) el._classes.add(c);
        return el;
      },
      markDirtyAggregate: () => {},
    },
  });

  const rStruct = bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'A' } });
  assert.equal(rStruct.handled, true);
  assert.equal(rStruct.kind, 'reconcile');
  assert.equal(rStruct.shortCircuited, false);
  assert.equal(reconcileCalls, 1);
  assert.equal(host.textContent, 'A');
  assert.equal(host._children[0].tagName, 'P');

  const rText1 = bridge(host, '纯文本一');
  assert.equal(rText1.kind, 'textOnly');
  assert.equal(rText1.handled, true);
  assert.equal(host._children.length, 1);
  assert.equal(host._children[0].nodeType, 3);
  assert.equal(host.textContent, '纯文本一');
  assert.equal(reconcileCalls, 1, 'plain text write did not invoke reconcileFn');

  const rText2 = bridge(host, '纯文本二');
  assert.equal(rText2.kind, 'textOnly');
  assert.equal(host.textContent, '纯文本二');
  assert.equal(reconcileCalls, 1);

  const rEmpty = bridge(host, '');
  assert.equal(rEmpty.kind, 'emptyClear');
  assert.equal(host.childNodes.length, 0);
  assert.equal(host.textContent, '');

  const rText3 = bridge(host, '   ');
  assert.equal(rText3.kind, 'textOnly');
  assert.equal(host.textContent, '   ');

  const beforeStruct2 = reconcileCalls;
  const rStruct2 = bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'B' } });
  assert.equal(rStruct2.handled, true);
  assert.equal(rStruct2.kind, 'reconcile');
  assert.ok(reconcileCalls >= beforeStruct2 + 1, 'returning to structured template reconciles cleanly');
  assert.equal(host._children[0].tagName, 'P');
  assert.equal(host.textContent, 'B');

  host.textContent = '外部改动';
  const rExt = bridge(host, '外部后的纯文本');
  assert.equal(rExt.kind, 'textOnly');
  assert.equal(host.textContent, '外部后的纯文本');
  assert.equal(host.childNodes.length, 1);
});
