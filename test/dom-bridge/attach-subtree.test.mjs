import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLazyNodeFactory,
  attachCompiledSubtree,
  createNodeIdentityCache,
} from '../../src/dom-bridge/attach-subtree.mjs';
import { createFakeDomEnv } from './helpers.mjs';

test('attach-subtree: lazy factory produces real UINode.prototype instances with full constructor-shaped fields and zero setter side effects', () => {
  const env = createFakeDomEnv();
  const sharedComputed = Object.freeze({ color: 'white', fontSize: '14px' });
  const doc = { name: 'fake-doc' };

  const factory = createLazyNodeFactory(env.UINode, {
    Style: env.Style,
    ClassList: env.ClassList,
    ownerDocument: doc,
    computedFor: (spec) => (spec.computed !== undefined ? spec.computed : sharedComputed),
  });

  const node = factory({
    tag: 'div',
    id: 'card-1',
    role: 'button',
    class: 'card   active',
    attrs: { 'data-key': 'knight', 'aria-label': '骑士' },
    style: 'color: red; background-image: url("data:image/svg+xml;base64,abc")',
    hidden: false,
  });

  assert.ok(node instanceof env.UINode, 'instanceof UINodeClass must be true');
  assert.equal(Object.getPrototypeOf(node), env.UINode.prototype);
  assert.ok(node.style, 'style must exist so shim.js:501 never falls back to root');
  assert.ok(node.classList);
  assert.ok(node.style._values && typeof node.style._values === 'object');

  assert.equal(node.tagName, 'DIV');
  assert.equal(node.nodeType, 1);
  assert.equal(node._id, 'card-1');
  assert.equal('id' in node.attrs, false, 'id stored in _id, not duplicated in attrs');
  assert.equal('class' in node.attrs, false);
  assert.equal('style' in node.attrs, false);
  assert.equal(node.role, 'button');
  assert.equal(node.attrs['data-key'], 'knight');
  assert.equal(node.attrs['aria-label'], '骑士');
  assert.ok(node._classes instanceof Set);
  assert.deepEqual(Array.from(node._classes), ['card', 'active']);

  // Style Proxy set trap never fired — values went straight into _values.
  assert.equal(env.calls.styleSetTrap, 0);
  assert.equal(node.style._values.color, 'red');
  assert.equal(node._inlineBackground, true, 'url( background flag set without Style Proxy set trap');

  assert.deepEqual(node._children, []);
  assert.equal(node.parentElement, null);
  assert.equal(node.parentNode, null);
  assert.equal(node.ownerDocument, doc, 'getter-only ownerDocument works via _ownerDocument');
  assert.ok(node._listeners instanceof Map);
  assert.equal(node._listeners.size, 0);
  assert.equal(node.dirty.layout, true);
  assert.equal(node.dirty.paint, true);
  assert.equal(node.layout.w, 0);
  assert.equal(node._computed, sharedComputed, '_computed reference shared from options.computedFor');
  assert.equal(node._computedTouched, true);
  assert.equal(node._bootRuleKeys, null);
  assert.equal(node._frame, null);

  // Per-node mutable fields are NEVER shared between instances.
  const n2 = factory({ tag: 'div' });
  assert.notEqual(n2._classes, node._classes);
  assert.notEqual(n2._children, node._children);
  assert.notEqual(n2.attrs, node.attrs);
  assert.notEqual(n2._listeners, node._listeners);
  assert.notEqual(n2.style._values, node.style._values);

  assert.equal(env.calls.markDirty, 0);
  assert.equal(env.calls.invalidateComputed, 0);
  assert.equal(env.calls.appendChild, 0);
  assert.equal(env.calls.innerHTMLSet, 0);
});

test('attach-subtree: factory avoids side-effecting prototype setters and handles data (state) vs dataset, img src deferral, text nodes, and identity cache', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, {
    Style: env.Style,
    ClassList: env.ClassList,
  });

  const img = factory({
    tag: 'img',
    src: 'assets/card.png',
    attrs: { alt: 'card' },
  });
  assert.equal(img.tagName, 'IMG');
  assert.equal(img.attrs.src, 'assets/card.png');
  assert.equal(env.calls.startImgLoad, 0, 'offscreen img factory must not fire startImgLoad immediately');
  assert.equal(env.calls.markDirty, 0);

  const text = factory({ type: 'text', text: '你好' });
  assert.equal(text.nodeType, 3);
  assert.equal(text.tagName, '#TEXT');
  assert.equal(text._text, '你好');
  assert.deepEqual(text.attrs, {});

  // Scroll state lives in node.data, not dataset attrs.
  const box = factory({ tag: 'div', data: { scrollTop: 5 }, dataAttrs: { tileId: '7' } });
  assert.equal(box.data.scrollTop, 5);
  assert.equal(box.attrs['data-tile-id'], '7');
  assert.equal('tileId' in box.data, false);

  // Slot-keyed identity caching: same slot returns exact same instance, distinct slots get distinct instances.
  const slotA = {};
  const slotB = {};
  const a1 = factory.nodeForSlot(slotA, { tag: 'span', class: 'same' });
  const a2 = factory.nodeForSlot(slotA, { tag: 'span', class: 'different' });
  const b1 = factory.nodeForSlot(slotB, { tag: 'span', class: 'same' });
  assert.equal(a1, a2, 'same instance slot -> same UINode identity');
  assert.notEqual(a1, b1, 'different slots never share a UINode even with identical tag/class');

  // data-attrs string conversion
  assert.equal(box.attrs['data-tile-id'], '7');
});

test('attach-subtree: initHostProxies hook and canvas/img special-tag hooks run correctly', () => {
  const env = createFakeDomEnv();
  let proxyCalls = 0;
  let canvasInitCalls = 0;

  class HostStyleProxy {
    constructor(node) {
      this.node = node;
      this._values = Object.create(null);
    }
    getPropertyValue(k) { return this._values[k]; }
  }

  const factory = createLazyNodeFactory(env.UINode, {
    initHostProxies(node) {
      proxyCalls += 1;
      node.style = new HostStyleProxy(node);
    },
    initCanvasNode(node) {
      canvasInitCalls += 1;
      node.attrs.canvasRef = 'GL_CANVAS_HANDLE';
      node.getContext = () => ({ fakeGL: true });
    },
  });

  const canvas = factory({ tag: 'canvas', style: { width: '100px' } });
  assert.ok(canvas.style instanceof HostStyleProxy);
  assert.equal(canvas.style.getPropertyValue('width'), '100px');
  assert.equal(canvas.attrs.canvasRef, 'GL_CANVAS_HANDLE');
  assert.equal(typeof canvas.getContext, 'function');
  assert.equal(canvasInitCalls, 1);

  // External canvasFactory bypass path for real createCanvasNode integration.
  const hostCanvas = env.makeNode('canvas');
  const f2 = createLazyNodeFactory(env.UINode, {
    Style: env.Style,
    ClassList: env.ClassList,
    canvasFactory: () => hostCanvas,
  });
  const c2 = f2({ tag: 'canvas', id: 'cv' });
  assert.equal(c2, hostCanvas);
  assert.equal(c2._id, 'cv');
});

test('attach-subtree: attachCompiledSubtree links directly inside adapter.suspend with zero appendChild calls, zero per-node PAINT_SOURCES, one mount record and one parent dirty mark', () => {
  const env = createFakeDomEnv();
  const sharedComputed = Object.freeze({ color: '#fff', display: 'flex' });
  const factory = createLazyNodeFactory(env.UINode, {
    Style: env.Style,
    ClassList: env.ClassList,
    computedFor: () => sharedComputed,
  });

  const parent = env.makeNode('div');
  const doc = { id: 'doc' };
  parent._ownerDocument = doc;

  let suspendDepth = 0;
  const paintSources = new Set();
  const observerRecords = [];
  const events = [];

  const adapter = {
    UINodeClass: env.UINode,
    Style: env.Style,
    ClassList: env.ClassList,
    factory,
    paintSources,
    pendingMutationCount: () => observerRecords.length,
    suspend(fn) {
      suspendDepth += 1;
      const observerLenAtEnter = observerRecords.length;
      const paintAtEnter = paintSources.size;
      try {
        const r = fn();
        // Inside suspend, observerRecords must NOT have grown and paintSources unchanged.
        assert.equal(observerRecords.length, observerLenAtEnter);
        assert.equal(paintSources.size, paintAtEnter);
        events.push({ type: 'suspendExit', depthBeforeDec: suspendDepth });
        return r;
      } finally {
        suspendDepth -= 1;
      }
    },
    recordMount(parentNode, children) {
      assert.equal(arguments.length, 2, 'recordMount(parent, children) exact 2-arg call');
      assert.equal(suspendDepth, 0, 'recordMount MUST run AFTER suspend exited');
      observerRecords.push({ parent: parentNode, children: children.slice() });
      events.push({ type: 'recordMount', count: children.length, op: 'insert' });
    },
    markParentDirty(parentNode) {
      assert.equal(suspendDepth, 0, 'markParentDirty MUST run AFTER suspend exited');
      parentNode.dirty.layout = true;
      events.push({ type: 'markParentDirty' });
    },
  };

  const ir = [
    {
      tag: 'section',
      class: 'deck',
      children: [
        { tag: 'span', class: 'name', children: [{ type: 'text', text: '骑士' }] },
        { tag: 'img', attrs: { src: 'icons/knight.png' } },
      ],
    },
    {
      tag: 'section',
      class: 'deck',
      children: [
        { tag: 'span', class: 'name', children: [{ type: 'text', text: '弓箭手' }] },
        { tag: 'span', class: 'cost', children: [{ type: 'text', text: '3' }] },
      ],
    },
  ];

  // Pre-populate internal nodes with appendChild traps? Factory never calls appendChild, so count stays 0.
  const stats = attachCompiledSubtree(parent, ir, adapter);

  assert.equal(stats.nodesCreated, 9, '2 section + 3 span + 1 img + 3 text = 9 nodes');
  assert.equal(stats.appendChildCallsAvoided, 9, '9 parent->child link relations linked directly without appendChild');
  assert.equal(stats.usedSuspend, true);
  assert.equal(stats.parentDirtyMarks, 1);
  assert.equal(stats.mountRecorded, true);
  assert.equal(stats.paintSourcesDeltaDuringSuspend, 0);
  assert.equal(stats.observerRecordsDeltaDuringSuspend, 0);
  assert.equal(suspendDepth, 0, 'suspend counter restored exactly');

  assert.equal(env.calls.appendChild, 0);
  assert.equal(env.calls.innerHTMLSet, 0);
  assert.equal(env.calls.styleSetTrap, 0);
  assert.equal(paintSources.size, 0, 'no internal node entered PAINT_SOURCES');
  assert.equal(observerRecords.length, 1, 'exactly one merged mount record');

  // Event order: suspendExit before recordMount and markParentDirty.
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf('suspendExit') < types.indexOf('recordMount'));
  assert.ok(types.indexOf('recordMount') < types.indexOf('markParentDirty'));

  assert.equal(parent._children.length, 2);
  for (const child of parent._children) {
    assert.equal(child.parentElement, parent);
    assert.equal(child.parentNode, parent);
    assert.equal(child.ownerDocument, doc, 'ownerDocument inherits from parent link');
    assert.equal(child._computed, sharedComputed);
    assert.equal(child._paintSource, undefined);
    for (const sub of child._children) {
      assert.equal(sub.parentElement, child);
    }
  }

  // replace mode detaches old children cleanly without removeChild storm.
  const oldChild = parent._children[0];
  const stats2 = attachCompiledSubtree(parent, [{ tag: 'p', text: 'hi' }], { ...adapter, replace: true });
  assert.equal(stats2.nodesDetached, 2);
  assert.equal(oldChild.parentElement, null);
  assert.equal(parent._children.length, 1);
  assert.equal(parent._children[0].tagName, 'P');
});

test('attach-subtree: deferred img load triggers once on mount commit when adapter.startImgLoad is injected', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, { Style: env.Style, ClassList: env.ClassList });
  const parent = env.makeNode('div');
  const loads = [];
  attachCompiledSubtree(parent, [
    { tag: 'img', src: 'a.png' },
    { tag: 'img', src: 'b.png' },
  ], {
    factory,
    suspend: (fn) => fn(),
    recordMount: () => {},
    markParentDirty: () => {},
    startImgLoad: (node, url, force) => loads.push({ node, url, force }),
  });
  assert.equal(loads.length, 2);
  assert.deepEqual(loads.map((l) => l.url), ['a.png', 'b.png']);
  assert.ok(loads.every((l) => l.force === false), 'hydrate uses force=false so loader skips already-loading src');
});

test('attach-subtree: createNodeIdentityCache keeps slot->node mapping isolated', () => {
  const cache = createNodeIdentityCache();
  const slot = {};
  const n1 = { name: 'a' };
  cache.set(slot, n1);
  assert.equal(cache.get(slot), n1);
  assert.equal(cache.slotOf(n1), slot);
  cache.delete(slot);
  assert.equal(cache.get(slot), undefined);
});
