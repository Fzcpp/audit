// M1287: innerHTML replacement must be clean — repeated sets never duplicate
// rows, "" removes everything, removed children detach (parentNode null) and
// surface in the bridge mutation queue via adapter push/record hooks.
// Pure Node only: real air-vnode VirtualDocument + real planReconcile/parseTemplate.

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

const ROW_HTML = '<div class="row">${label}</div>';

function newHost(doc) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  return host;
}

function rowsOf(host) {
  return [...host.childNodes].filter(
    (c) => c.nodeType === 1 && (c._attrs ? [...c._attrs.entries()].some(([k, v]) => k === 'class' && String(v).split(/\s+/).includes('row')) : String(c.tagName).toUpperCase() === 'DIV'),
  );
}

function makeBridge(doc, tpl, opts = {}) {
  const records = { pushTreeMutation: [], recordStructure: [], markParentDirty: [] };
  const adapter = {
    pushTreeMutation(kind, target, detail) {
      records.pushTreeMutation.push({ kind, target, detail });
    },
    recordStructure(el, detail) {
      records.recordStructure.push({ el, detail });
    },
    markParentDirty(el) {
      records.markParentDirty.push(el);
    },
  };
  const factory = (spec) => {
    if (spec && (spec.tag === '#text' || spec.tagName === '#TEXT' || spec.type === 'text' || spec.nodeType === 3)) {
      const t = doc.createTextNode(spec.text != null ? String(spec.text) : '');
      return t;
    }
    const tag = (spec && (spec.tag || spec.tagName)) || 'div';
    const el = doc.createElement(String(tag));
    return el;
  };
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    nodeFactory: factory,
    adapter,
    ...opts,
  });
  return { bridge, records, adapter };
}

function removedNodesFromRecords(records) {
  const out = [];
  for (const r of records.pushTreeMutation) {
    if (r.detail && r.detail.op === 'remove' && r.detail.child) out.push(r.detail.child);
  }
  for (const r of records.recordStructure) {
    if (r.detail && Array.isArray(r.detail.removedNodes)) {
      for (const item of r.detail.removedNodes) if (item && item.node) out.push(item.node);
    }
  }
  return out;
}

test('M1287: setting innerHTML twice with the same row leaves exactly 1 .row and 1 text node', () => {
  const doc = createVirtualDocument();
  const tpl = parseTemplate({ key: 'm1287-row', html: ROW_HTML });
  const { bridge } = makeBridge(doc, tpl);
  const host = newHost(doc);

  const r1 = bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r1.handled, true, `first write handled (reason=${r1.reason})`);
  assert.equal(rowsOf(host).length, 1, 'exactly one .row after first write');
  assert.equal(host.childNodes.length, 1);
  const row1 = rowsOf(host)[0];
  assert.equal(row1.childNodes.length, 1, 'row has exactly one child (text)');
  assert.equal(row1.childNodes[0].nodeType, 3);
  assert.equal(row1.textContent, '当前卡组');

  const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r2.handled, true, `second write handled (reason=${r2.reason})`);
  assert.equal(rowsOf(host).length, 1, `duplicate .row rows after second write: ${rowsOf(host).length}`);
  assert.equal(host.childNodes.length, 1, `host childNodes=${host.childNodes.map((c) => c.tagName + ':' + c.textContent).join(',')}`);
  assert.equal(rowsOf(host)[0].childNodes.length, 1);
  assert.equal(rowsOf(host)[0].textContent, '当前卡组');
  // Same skeleton+values: node identity should be reused, not duplicated/rebuilt.
  assert.equal(rowsOf(host)[0], row1, 'identical re-render must reuse the row node');
});

test('M1287: changing slot text on re-render still leaves exactly 1 .row', () => {
  const doc = createVirtualDocument();
  const tpl = parseTemplate({ key: 'm1287-row2', html: ROW_HTML });
  const { bridge } = makeBridge(doc, tpl);
  const host = newHost(doc);

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } }).handled, true);
  const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { label: '新卡组X' } });
  assert.equal(r2.handled, true);
  assert.equal(rowsOf(host).length, 1);
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.textContent, '新卡组X');
});

test('M1287: setting innerHTML to "" removes all children and detaches old rows', () => {
  const doc = createVirtualDocument();
  const tpl = parseTemplate({ key: 'm1287-row3', html: ROW_HTML });
  const { bridge, records } = makeBridge(doc, tpl);
  const host = newHost(doc);

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } }).handled, true);
  const row = rowsOf(host)[0];
  const textNode = row.childNodes[0];
  assert.ok(row);

  records.pushTreeMutation.length = 0;
  records.recordStructure.length = 0;

  const r = bridge(host, '');
  assert.equal(r.handled, true, `emptyClear handled (kind=${r.kind})`);
  assert.equal(host.childNodes.length, 0, 'all children removed by ""');
  assert.equal(row.parentNode, null, 'removed row must be detached (parentNode null)');
  assert.equal(textNode.parentNode, row, 'text stays inside the detached row subtree');

  const removed = removedNodesFromRecords(records);
  assert.ok(removed.includes(row), 'bridge mutation queue must reflect the removal (AIR side removes from render tree)');
});

test('M1287: after "" clear, a fresh row write yields exactly 1 row (no zombie leftovers)', () => {
  const doc = createVirtualDocument();
  const tpl = parseTemplate({ key: 'm1287-row4', html: ROW_HTML });
  const { bridge } = makeBridge(doc, tpl);
  const host = newHost(doc);

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } }).handled, true);
  const row1 = rowsOf(host)[0];
  assert.equal(bridge(host, '').handled, true);
  assert.equal(host.childNodes.length, 0);

  const r = bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r.handled, true, `rewrite after clear handled (reason=${r.reason})`);
  assert.equal(rowsOf(host).length, 1);
  assert.equal(host.childNodes.length, 1);
  assert.notEqual(rowsOf(host)[0], row1);
  assert.equal(row1.parentNode, null);
});

test('M1287: raw string form (no registered skeleton) falls back cleanly without duplicating', () => {
  // A plain string write with no template hit must return handled:false so the
  // caller falls back to native parsing — and must not half-append nodes.
  const doc = createVirtualDocument();
  const tpl = parseTemplate({ key: 'm1287-row5', html: ROW_HTML });
  const { bridge } = makeBridge(doc, tpl);
  const host = newHost(doc);

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { label: '当前卡组' } }).handled, true);
  assert.equal(host.childNodes.length, 1);

  const miss = bridge(host, '<div class="row">当前卡组</div>');
  // Either handled via fast-path/reconcile, or honest fallback. In both cases
  // the bridge itself must not leave a second row behind.
  if (miss.handled) {
    assert.equal(rowsOf(host).length, 1, 'handled raw write must leave exactly one row');
  } else {
    assert.equal(miss.fallback, 'parseFragment');
    assert.equal(host.childNodes.length, 1, 'fallback miss must not append anything');
    assert.equal(rowsOf(host).length, 1);
  }
});

test('M1287: switching templates replaces children cleanly (old row detached, new row single)', () => {
  const doc = createVirtualDocument();
  const tplA = parseTemplate({ key: 'm1287-a', html: '<div class="row">${label}</div>' });
  const tplB = parseTemplate({ key: 'm1287-b', html: '<span class="other">${label}</span>' });
  const records = [];
  const adapter = {
    pushTreeMutation(kind, target, detail) { records.push({ kind, target, detail }); },
  };
  const factory = (spec) => {
    if (spec && (spec.tag === '#text' || spec.tagName === '#TEXT' || spec.type === 'text' || spec.nodeType === 3)) return doc.createTextNode(spec.text != null ? String(spec.text) : '');
    return doc.createElement(String((spec && (spec.tag || spec.tagName)) || 'div'));
  };
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    nodeFactory: factory,
    adapter,
  });
  const host = newHost(doc);

  const r1 = bridge(host, { skeleton: tplA.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r1.handled, true, `tplA handled (reason=${r1.reason})`);
  const rowA = host.childNodes[0];
  assert.ok(rowA);

  const r2 = bridge(host, { skeleton: tplB.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r2.handled, true, `tplB handled (reason=${r2.reason})`);
  assert.equal(host.childNodes.length, 1, `exactly one child after template switch, got ${host.childNodes.length}`);
  assert.notEqual(host.childNodes[0], rowA);
  assert.equal(rowA.parentNode, null, 'old template row must be detached');
  assert.equal(host.textContent, '当前卡组');
});

test('M1287: plain-text innerHTML twice leaves a single text node (no duplicate text)', () => {
  const doc = createVirtualDocument();
  const tpl = parseTemplate({ key: 'm1287-row7', html: ROW_HTML });
  const { bridge } = makeBridge(doc, tpl);
  const host = newHost(doc);

  const r1 = bridge(host, '当前卡组');
  assert.equal(r1.handled, true);
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.childNodes[0].nodeType, 3);

  const r2 = bridge(host, '当前卡组');
  assert.equal(r2.handled, true);
  assert.equal(host.childNodes.length, 1, `duplicate text nodes: ${host.childNodes.length}`);
  assert.equal(host.textContent, '当前卡组');

  const r3 = bridge(host, '');
  assert.equal(r3.handled, true);
  assert.equal(host.childNodes.length, 0);
});

test('M1287 P2-1: nested template switch reconciles in place (wrap/row identity preserved, nested insert recorded on wrap)', () => {
  const doc = createVirtualDocument();
  const tplA = parseTemplate({ key: 'm1287-nest-a', html: '<div class="wrap"><span class="row">${label}</span></div>' });
  const tplB = parseTemplate({ key: 'm1287-nest-b', html: '<div class="wrap"><span class="row">${label}</span><span class="row2">X</span></div>' });
  const { records, adapter } = makeBridge(doc, tplA);
  const registryBridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    nodeFactory: (spec) => (spec && (spec.tag === '#text' || spec.nodeType === 3))
      ? doc.createTextNode(spec.text != null ? String(spec.text) : '')
      : doc.createElement(String((spec && spec.tag) || 'div')),
    adapter,
  });
  const host = newHost(doc);
  const r1 = registryBridge(host, { skeleton: tplA.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r1.handled, true, `nested A handled (reason=${r1.reason})`);
  const wrap = host.childNodes[0];
  const row = wrap.childNodes[0];
  assert.equal(wrap.childNodes.length, 1);

  records.pushTreeMutation.length = 0;
  const r2 = registryBridge(host, { skeleton: tplB.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r2.handled, true, `nested B handled (reason=${r2.reason})`);
  assert.equal(r2.fullRebuildApplied, false, 'nested-only divergence must not full-rebuild the top level');
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.childNodes[0], wrap, 'wrap node identity must be preserved');
  assert.equal(wrap.childNodes[0], row, 'row node identity must be preserved');
  assert.equal(wrap.childNodes.length, 2, 'nested sibling inserted inside wrap');
  assert.equal(wrap.childNodes[1].textContent, 'X');
  assert.equal(wrap.childNodes[1].parentNode, wrap);
  assert.ok(
    records.pushTreeMutation.some((r) => r.target === wrap && r.detail && r.detail.op === 'rebuild' && Array.isArray(r.detail.children) && r.detail.children.length === 2),
    'a structure rebuild record must target the wrap with its 2 live children',
  );
});

test('M1287 P2-1: nested template switch removing a sibling detaches it and records the remove on wrap', () => {
  const doc = createVirtualDocument();
  const tplA = parseTemplate({ key: 'm1287-nest-c', html: '<div class="wrap"><span class="row">${label}</span><span class="row2">X</span></div>' });
  const tplB = parseTemplate({ key: 'm1287-nest-d', html: '<div class="wrap"><span class="row">${label}</span></div>' });
  const records = { pushTreeMutation: [], recordStructure: [], markParentDirty: [] };
  const adapter = {
    pushTreeMutation(kind, target, detail) { records.pushTreeMutation.push({ kind, target, detail }); },
    recordStructure(el, detail) { records.recordStructure.push({ el, detail }); },
    markParentDirty(el) { records.markParentDirty.push(el); },
  };
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    nodeFactory: (spec) => (spec && (spec.tag === '#text' || spec.nodeType === 3))
      ? doc.createTextNode(spec.text != null ? String(spec.text) : '')
      : doc.createElement(String((spec && spec.tag) || 'div')),
    adapter,
  });
  const host = newHost(doc);
  assert.equal(bridge(host, { skeleton: tplA.templateKey, slotData: { label: '当前卡组' } }).handled, true);
  const wrap = host.childNodes[0];
  const row = wrap.childNodes[0];
  const row2 = wrap.childNodes[1];
  assert.equal(wrap.childNodes.length, 2);

  records.pushTreeMutation.length = 0;
  const r2 = bridge(host, { skeleton: tplB.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r2.handled, true, `remove handled (reason=${r2.reason})`);
  assert.equal(r2.fullRebuildApplied, false, 'nested removal must not full-rebuild the top level');
  assert.equal(host.childNodes[0], wrap, 'wrap identity preserved on nested removal');
  assert.equal(wrap.childNodes[0], row, 'row identity preserved on nested removal');
  assert.equal(wrap.childNodes.length, 1, 'exactly the row remains inside wrap');
  assert.equal(row2.parentNode, null, 'removed nested row must be detached');
  assert.ok(
    records.pushTreeMutation.some((r) => r.target === wrap && r.detail && r.detail.op === 'remove' && r.detail.child === row2),
    'a remove record for the detached nested row must target the wrap',
  );
});

test('M1287 P2-1: top-level sibling add via template switch keeps host clean (exactly 2 children, no duplicates)', () => {
  const doc = createVirtualDocument();
  const tplA = parseTemplate({ key: 'm1287-top-a', html: '<div class="wrap"><span class="row">${label}</span></div>' });
  const tplB = parseTemplate({ key: 'm1287-top-b', html: '<div class="wrap"><span class="row">${label}</span></div><span class="extra">E</span>' });
  const b2 = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    nodeFactory: (spec) => (spec && (spec.tag === '#text' || spec.nodeType === 3))
      ? doc.createTextNode(spec.text != null ? String(spec.text) : '')
      : doc.createElement(String((spec && spec.tag) || 'div')),
    adapter: { pushTreeMutation() {} },
  });
  const host = newHost(doc);
  assert.equal(b2(host, { skeleton: tplA.templateKey, slotData: { label: '当前卡组' } }).handled, true);
  const wrap = host.childNodes[0];

  const r2 = b2(host, { skeleton: tplB.templateKey, slotData: { label: '当前卡组' } });
  assert.equal(r2.handled, true, `top-level switch handled (reason=${r2.reason})`);
  assert.equal(host.childNodes.length, 2, `exactly wrap+extra at top level, got ${host.childNodes.length}`);
  assert.equal(host.childNodes[0], wrap, 'matched wrap keeps identity on top-level add');
  assert.equal(wrap.childNodes.length, 1, 'wrap subtree untouched (no stale duplicate rows)');
  assert.equal(host.textContent, '当前卡组E');
});
