import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeInnerHTMLInterceptor,
  coalesceSameFrameWrites,
  skeletonFromParts,
  encodeBridgeKey,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { createFakeDomEnv } from './helpers.mjs';

function makeSimpleTemplate({ fingerprint, targetTag = 'DIV', contextFingerprint = 'ctx-0', childrenSpec = [] } = {}) {
  return {
    skeletonFingerprint: fingerprint,
    targetTag,
    contextFingerprint,
    fastEligible: true,
    childrenSpec,
  };
}

function link(parent, child) {
  parent._children.push(child);
  child.parentElement = parent;
  child.parentNode = parent;
  return child;
}

// Minimal pure-JS reconcile implementation for tests: reuses by position when tag matches.
function makeTestReconcile(env) {
  const calls = [];
  const reconcileFn = (currentChildren, template, slotData) => {
    calls.push({ currentChildren: currentChildren.slice(), template, slotData });
    const ops = [];
    const specList = template.childrenSpec || [];
    for (let i = 0; i < specList.length; i += 1) {
      const spec = specList[i];
      const existing = currentChildren[i];
      if (existing && existing.tagName === String(spec.tag).toUpperCase()) {
        if (spec.text !== undefined) {
          let textChild = (existing._children || [])[0];
          if (!textChild || textChild.nodeType !== 3) {
            textChild = env.makeNode('#text');
            textChild.nodeType = 3;
            textChild._text = '';
            link(existing, textChild);
          }
          const nextText = typeof spec.text === 'function' ? spec.text(slotData) : spec.text;
          if (textChild._text !== nextText) {
            ops.push({ op: 'updateText', node: textChild, text: nextText });
          }
        }
        if (spec.attrs) {
          for (const [k, v] of Object.entries(spec.attrs)) {
            const val = typeof v === 'function' ? v(slotData) : v;
            if (existing.attrs[k] !== val) {
              ops.push({ op: 'updateAttr', node: existing, name: k, value: val });
            }
          }
        }
      } else {
        const fresh = env.makeNode(spec.tag);
        if (spec.attrs) {
          for (const [k, v] of Object.entries(spec.attrs)) {
            fresh.attrs[k] = String(typeof v === 'function' ? v(slotData) : v);
          }
        }
        if (spec.text !== undefined) {
          const tc = env.makeNode('#text');
          tc.nodeType = 3;
          tc._text = typeof spec.text === 'function' ? spec.text(slotData) : spec.text;
          link(fresh, tc);
        }
        ops.push({ op: 'insertBefore', node: fresh, before: null });
      }
    }
    for (let i = specList.length; i < currentChildren.length; i += 1) {
      ops.push({ op: 'remove', node: currentChildren[i] });
    }
    return { ops, fullReplace: false };
  };
  reconcileFn.calls = calls;
  return reconcileFn;
}

test('innerhtml-bridge: triple key (skeletonFingerprint + tagName + contextFingerprint) hit reuses child UINode identity without re-appending', () => {
  const env = createFakeDomEnv();
  const host = env.makeNode('div');
  const span1 = env.makeNode('span');
  const span2 = env.makeNode('span');
  const t1 = env.makeNode('#text');
  t1.nodeType = 3;
  t1._text = '旧卡1';
  const t2 = env.makeNode('#text');
  t2.nodeType = 3;
  t2._text = '旧卡2';
  link(span1, t1);
  link(span2, t2);
  link(host, span1);
  link(host, span2);
  span1.attrs.title = 'keep-untouched-if-diff';
  span1._listeners.set('click', new Set());
  span1.attrs['data-card-id'] = 'old-id';

  const template = makeSimpleTemplate({
    fingerprint: 'skel-1',
    targetTag: 'DIV',
    contextFingerprint: 'ctx-A',
    childrenSpec: [
      { tag: 'span', text: (s) => s.name1, attrs: { 'data-card-id': (s) => s.id1 } },
      { tag: 'span', text: (s) => s.name2, attrs: { 'data-card-id': (s) => s.id2 } },
    ],
  });

  const templateRegistry = new Map();
  templateRegistry.set(encodeBridgeKey('skel-1', 'DIV', 'ctx-A'), template);
  const reconcileFn = makeTestReconcile(env);

  const writeInnerHTML = makeInnerHTMLInterceptor({
    templateRegistry,
    reconcileFn,
    contextFingerprintOf: (el) => (el._ctxId || 'ctx-A'),
  });

  // Write once with changed slot data: same skeleton, new values.
  const res = writeInnerHTML(host, { skeleton: 'skel-1', slotData: { name1: '圣骑', name2: '法师', id1: 'a', id2: 'b' } });

  assert.equal(res.handled, true);
  assert.equal(res.structureChanged, false, 'only text/attrs changed -> not a structure rebuild');
  assert.equal(res.identitySequenceUnchanged, true);
  assert.equal(env.calls.appendChild, 0, 'reused children are never re-appended');
  assert.equal(env.calls.innerHTMLSet, 0);

  // Exact object identity preserved.
  assert.equal(host._children[0], span1);
  assert.equal(host._children[1], span2);
  assert.equal(span1._children[0], t1);
  assert.equal(span2._children[0], t2);

  // Content updated and dataset present.
  assert.equal(t1._text, '圣骑');
  assert.equal(t2._text, '法师');
  assert.equal(span1.attrs['data-card-id'], 'a');
  assert.equal(span2.attrs['data-card-id'], 'b');

  // Host listeners/dataset intact.
  assert.equal(span1._listeners.has('click'), true);
});

test('innerhtml-bridge: misses return { handled:false, fallback:\'parseFragment\' } on skeleton, target tag, or context mismatch, and never read innerHTML getter', () => {
  const env = createFakeDomEnv();
  const host = env.makeNode('div');
  Object.defineProperty(host, 'innerHTML', {
    get() { throw new Error('MUST NOT READ innerHTML getter'); },
    set() { throw new Error('MUST NOT SET innerHTML'); },
    configurable: true,
  });

  const template = makeSimpleTemplate({ fingerprint: 'skel-1', targetTag: 'DIV', contextFingerprint: 'ctx-A' });
  const templateRegistry = new Map([[encodeBridgeKey('skel-1', 'DIV', 'ctx-A'), template]]);
  const reconcileFn = makeTestReconcile(env);

  const writeInnerHTML = makeInnerHTMLInterceptor({
    templateRegistry,
    reconcileFn,
    contextFingerprintOf: () => 'ctx-A',
  });

  // 1. Skeleton mismatch
  const missSkel = writeInnerHTML(host, '<span>different skeleton</span>');
  assert.equal(missSkel.handled, false);
  assert.equal(missSkel.fallback, 'parseFragment');

  // 2. Target tag mismatch
  host.tagName = 'TBODY';
  const missTag = writeInnerHTML(host, { skeleton: 'skel-1' });
  assert.equal(missTag.handled, false);
  assert.equal(missTag.fallback, 'parseFragment');
  host.tagName = 'DIV';

  // 3. Context fingerprint mismatch
  const writeWithCtx = makeInnerHTMLInterceptor({
    templateRegistry,
    reconcileFn,
    contextFingerprintOf: () => 'ctx-B',
  });
  const missCtx = writeWithCtx(host, { skeleton: 'skel-1' });
  assert.equal(missCtx.handled, false);
  assert.equal(missCtx.fallback, 'parseFragment');
  assert.equal(reconcileFn.calls.length, 0, 'reconcileFn never called on cache miss');
});

test('innerhtml-bridge: pure static string template matching and skeletonFromParts canonicalization', () => {
  const env = createFakeDomEnv();
  const host = env.makeNode('div');
  const s1 = skeletonFromParts(['<div class="x">', '</div>']);
  const s2 = skeletonFromParts(['<div class="x">', '</div>']);
  assert.equal(s1, s2);
  assert.notEqual(s1, skeletonFromParts(['<div class="x">', '</div><span>']));

  const template = makeSimpleTemplate({ fingerprint: s1, targetTag: 'DIV', contextFingerprint: '0' });
  const registry = new Map([[s1, { ...template, contextFingerprint: undefined, targetTag: undefined }]]);
  // Also test direct object registry keyed by skeleton string.
  const sb = skeletonFromParts(['<b>', '</b>']);
  const reg2 = { [sb]: { skeletonFingerprint: sb, fastEligible: true, childrenSpec: [{ tag: 'b', text: (v) => v }] } };
  const reconcileFn = makeTestReconcile(env);
  const writeInnerHTML = makeInnerHTMLInterceptor({
    templateRegistry: reg2,
    reconcileFn,
    contextFingerprintOf: undefined,
  });

  const res = writeInnerHTML(host, ['<b>', '</b>'], ['hi']);
  assert.equal(res.handled, true);
  assert.equal(host._children[0].tagName, 'B');
});

test('innerhtml-bridge: slot safety gate rejects text containing < or & and attr containing quote, returning fallback parseFragment', () => {
  const env = createFakeDomEnv();
  const host = env.makeNode('div');
  const template = makeSimpleTemplate({ fingerprint: 'skel-unsafe', targetTag: 'DIV', contextFingerprint: 'ctx-A' });
  template.slots = [{ kind: 'text', name: 'label' }, { kind: 'attr', quote: '"', name: 'title' }];
  const registry = new Map([[encodeBridgeKey('skel-unsafe', 'DIV', 'ctx-A'), template]]);
  const reconcileFn = makeTestReconcile(env);
  const writeInnerHTML = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn,
    contextFingerprintOf: () => 'ctx-A',
  });

  const badText = writeInnerHTML(host, { skeleton: 'skel-unsafe', slotData: { label: '<b>注入</b>' } });
  assert.equal(badText.handled, false);
  assert.equal(badText.fallback, 'parseFragment');

  const badEntity = writeInnerHTML(host, { skeleton: 'skel-unsafe', slotData: { label: 'A & B' } });
  assert.equal(badEntity.handled, false);
  assert.equal(badEntity.fallback, 'parseFragment');

  const badQuote = writeInnerHTML(host, {
    skeleton: 'skel-unsafe',
    slotData: { label: '正常文本' },
    slotSpecs: [
      { kind: 'text', name: 'label' },
      { kind: 'attr', quote: '"', name: 'title' },
    ],
  });
  assert.equal(badQuote.handled, true);

  const badAttr = writeInnerHTML(host, {
    skeleton: 'skel-unsafe',
    slotData: { label: '正常文本', title: '" onclick="alert(1)' },
  });
  assert.equal(badAttr.handled, false);
  assert.equal(badAttr.fallback, 'parseFragment');
});

test('innerhtml-bridge: adapter.applyOps hook and suspend wrapper used when injected', () => {
  const env = createFakeDomEnv();
  const host = env.makeNode('div');
  const span = env.makeNode('span');
  link(host, span);
  const ops = [{ op: 'updateText', node: span, text: 'new' }];
  const applied = [];
  let suspendWraps = 0;
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([['sk', { fastEligible: true, skeletonFingerprint: 'sk' }]]),
    reconcileFn: () => ({ ops }),
    contextFingerprintOf: () => 'c',
    applyOps: (el, o) => {
      for (const op of o) {
        applied.push(op.op);
        op.node._text = op.text;
      }
      return { applied: true, textChanged: true, structureChanged: false };
    },
    suspend: (fn) => { suspendWraps += 1; return fn(); },
  });
  const res = bridge(host, { skeleton: 'sk' });
  assert.equal(res.handled, true);
  assert.deepEqual(applied, ['updateText']);
  assert.equal(suspendWraps, 1);
});

test('innerhtml-bridge: coalesceSameFrameWrites pure function keeps last write per container within batches and never spans barriers', () => {
  const c1 = { name: 'c1' };
  const c2 = { name: 'c2' };
  const plan = coalesceSameFrameWrites([
    { element: c1, html: 'A1' },
    { element: c2, html: 'B1' },
    { element: c1, html: 'A2' },
    { type: 'barrier', reason: 'offsetWidth' },
    { element: c1, html: 'A3' },
    { element: c1, html: 'A4' },
  ]);

  assert.equal(plan.batches.length, 2);
  assert.equal(plan.batches[0].writes.length, 2);
  assert.deepEqual(plan.batches[0].writes.map((w) => w.html), ['B1', 'A2'], 'ordered by last write occurrence');
  assert.equal(plan.batches[1].writes.length, 1);
  assert.equal(plan.batches[1].writes[0].html, 'A4');
  assert.equal(plan.barriers.length, 1);
  assert.equal(plan.barriers[0].reason, 'offsetWidth');
  assert.equal(plan.stats.droppedWrites, 2);
});

test('innerhtml-bridge: stateful coalesceSameFrameWrites flushes at explicit geometry, focus, event barriers and flushes', () => {
  const committed = [];
  const coalescer = coalesceSameFrameWrites((el, html, slotData) => {
    committed.push({ el: el.name, html, slotData });
    return html;
  });

  const host = { name: 'deck' };
  const other = { name: 'side' };

  coalescer.write(host, '<b>A</b>');
  coalescer.write(host, '<b>B</b>');
  assert.equal(committed.length, 0, 'writes pending inside sync window are not committed twice');
  assert.equal(coalescer.pendingCount, 1);

  // Geometry read barrier must flush BEFORE returning.
  coalescer.barrier('geometry:offsetWidth', host);
  assert.deepEqual(committed, [{ el: 'deck', html: '<b>B</b>', slotData: undefined }]);
  assert.equal(coalescer.pendingCount, 0);

  coalescer.write(host, '<b>C</b>');
  coalescer.write(other, '<i>D</i>');
  // Focus barrier scoped to host flushes only host.
  coalescer.barrier('focus', host);
  assert.deepEqual(committed[1], { el: 'deck', html: '<b>C</b>', slotData: undefined });
  assert.equal(committed.length, 2);
  assert.equal(coalescer.pendingCount, 1, 'unrelated container other still pending');

  // Event dispatch barrier flushes all remaining.
  coalescer.barrier('event-dispatch');
  assert.equal(committed.length, 3);
  assert.equal(committed[2].html, '<i>D</i>');
  assert.equal(coalescer.pendingCount, 0);

  // Explicit flush() works without barrier reason.
  coalescer.write(host, 'F');
  coalescer.flush(host);
  assert.equal(committed[3].html, 'F');

  // Helpers run fn AFTER barrier flush.
  let observedBeforeFn = null;
  coalescer.write(host, 'before-focus');
  coalescer.runWithBarrier('focus', host, () => { observedBeforeFn = committed[committed.length - 1].html; });
  assert.equal(observedBeforeFn, 'before-focus');
  assert.ok(coalescer.stats.coalescedWrites >= 1);
  assert.ok(coalescer.stats.barrierCount >= 4);
});

test('innerhtml-bridge: virtual-plan reconcileFn (dependency-injected planner) preserves child UINode identity and updates only changed slots', () => {
  class NodeLike {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = tag === '#text' ? 3 : 1;
      this._children = [];
      this._text = '';
      this.attrs = {};
      this._classes = new Set();
      this.style = { _values: {} };
      this._listeners = new Map();
      this.markDirty = () => {};
    }
  }

  let seq = 0;
  const template = { skeletonFingerprint: 'sk-card', targetTag: 'DIV', contextFingerprint: 'ctx', fastEligible: true };
  const reconcileFn = (oldTree, t, slotData) => {
    const ops = [];
    const outKids = [];
    const specs = [{ tag: 'span', key: 'name' }, { tag: 'span', key: 'cost' }];
    for (let i = 0; i < 2; i += 1) {
      const text = String(slotData[specs[i].key]);
      const oldV = oldTree && oldTree.children ? oldTree.children[i] : null;
      if (!oldV) {
        const id = 'v' + (++seq);
        const fresh = {
          __virtualNode: true, type: 'element', id, tag: 'span', attrs: {}, classes: [], style: {},
          children: [{ __virtualNode: true, type: 'text', id: id + '-t', text }],
        };
        ops.push({ op: 'insertBefore', node: fresh, before: null });
        outKids.push(fresh);
      } else {
        if (oldV.children[0].text !== text) {
          ops.push({ op: 'updateText', node: oldV.children[0], text });
          oldV.children[0].text = text;
        }
        outKids.push(oldV);
      }
    }
    return { ops, tree: { type: 'root', children: outKids } };
  };

  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([['sk-card', template]]),
    reconcileFn,
    contextFingerprintOf: () => 'ctx',
    reconcileInputMode: 'virtual',
    nodeFactory: (spec) => new NodeLike(spec.tag === '#text' ? '#text' : spec.tag),
  });

  const host = new NodeLike('div');
  const r1 = bridge(host, { skeleton: 'sk-card', slotData: { name: 'Knight', cost: '3' } });
  assert.equal(r1.handled, true);
  assert.equal(host._children.length, 2);
  assert.equal(host._children[0]._children[0]._text, 'Knight');

  const c0 = host._children[0];
  const c1 = host._children[1];
  const t0 = c0._children[0];

  const r2 = bridge(host, { skeleton: 'sk-card', slotData: { name: 'Mage', cost: '5' } });
  assert.equal(r2.handled, true);
  assert.equal(r2.structureChanged, false);
  assert.equal(r2.ops.length, 2, 'only two text diffs');
  assert.equal(host._children[0], c0);
  assert.equal(host._children[1], c1);
  assert.equal(c0._children[0], t0, 'existing text node identity also preserved');
  assert.equal(t0._text, 'Mage');
  assert.equal(host._children[1]._children[0]._text, '5');
});

test('innerhtml-bridge: miss return object is deep-equal to exact { handled:false, fallback:\'parseFragment\' }', () => {
  const env = createFakeDomEnv();
  const host = env.makeNode('div');
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map(),
    reconcileFn: () => ({ ops: [] }),
  });
  assert.deepEqual(bridge(host, '<span>x</span>'), { handled: false, fallback: 'parseFragment' });
});
