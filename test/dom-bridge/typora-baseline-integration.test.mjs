import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findTyporaRoot } from './helpers.mjs';
import { createLazyNodeFactory, attachCompiledSubtree } from '../../src/dom-bridge/attach-subtree.mjs';
import { attachComputedCache, getComputedStyleBridged } from '../../src/dom-bridge/computed-cache.mjs';
import { setAttributeGuarded, removeAttributeGuarded, createDataset } from '../../src/dom-bridge/value-guards.mjs';
import { dispatchEventW3C } from '../../src/dom-bridge/events.mjs';

const typoraRoot = findTyporaRoot();

test('real tree.js UINode integration (pure Node import of locked typora baseline)', async (t) => {
  if (!typoraRoot) {
    t.skip('typora-wt-audit baseline checkout not present (clean standalone clone)');
    return;
  }

  const treeUrl = pathToFileURL(path.join(typoraRoot, 'compat/src/ui/tree.js')).href;
  const mod = await import(treeUrl);
  const { UINode, Style, ClassList, resolveComputedStyle, peekPaintSources, peekInvalidations, matches } = mod;

  // Record baseline PAINT_SOURCES size without mutating it; our bridge must not grow it.

  // 1. Factory produces real UINode instances with working getters (className, ownerDocument, children).
  const factory = createLazyNodeFactory(UINode, {
    Style,
    ClassList,
    computedFor: (spec) => ({ color: 'rgb(255, 0, 0)', fontSize: '16px', display: 'block', _vars: undefined }),
  });
  const root = new UINode('div');
  root._ownerDocument = { marker: 'doc' };

  const ir = [
    {
      tag: 'button',
      class: 'card active',
      id: 'card-btn',
      attrs: { 'data-id': 'knight' },
      style: { width: '100px', color: 'red' },
      children: [{ tag: 'span', children: [{ type: 'text', text: '骑士' }] }],
    },
  ];

  const beforePaintSources = peekPaintSources().size;
  const beforeInvalidations = peekInvalidations(root).length;
  const parentDirtyCalls = [];
  let suspendDepth = 0;

  // Host adapter connecting suspend/mount/dirty hooks (typical tree.js adapter wiring).
  const suspendBox = { suspendCount: 0 };
  const adapter = {
    UINodeClass: UINode,
    factory,
    suspend(fn) {
      suspendBox.suspendCount += 1;
      return fn();
    },
    recordMount(parent, children, info) {
      assert.equal(parent._children.length, children.length);
    },
    markParentDirty(parent) {
      parentDirtyCalls.push(parent);
      parent.dirty.layout = true;
    },
    markDirtyAggregate(node, kind) {
      // Simulates tree.js markDirtyAggregate via official API for parent only.
      node.markDirtyAggregate(kind);
    },
  };

  const stats = attachCompiledSubtree(root, ir, adapter);
  assert.ok(stats.nodesCreated >= 3);
  assert.equal(root._children.length, 1);
  const btn = root._children[0];

  assert.ok(btn instanceof UINode);
  assert.ok(btn instanceof UINode, 'instanceof UINode works');
  assert.equal(btn.className, 'card active', 'ClassList prototype getter works');
  assert.equal(btn.id, 'card-btn', '_id reflection works');
  assert.equal('id' in btn.attrs, false);
  assert.equal(btn.ownerDocument, root._ownerDocument, 'ownerDocument walks parentElement to root _ownerDocument');
  assert.equal(btn.children.length, 1, 'prototype `children` getter works');
  assert.equal(btn.textContent, '骑士', 'textContent getter works');
  assert.equal(peekPaintSources().length, 0, 'no node entered real tree.js PAINT_SOURCES');
  assert.equal(peekPaintSources().size, beforePaintSources);

  // Guarded attribute / dataset / src on REAL UINode prototype.
  const r1 = setAttributeGuarded(btn, 'data-dragged', '1');
  assert.equal(r1.changed, true);
  assert.notEqual(r1.dirty, 'layout');
  const ds = createDataset(btn);
  assert.equal(ds.dragged, '1');
  assert.equal(delete ds.dragged, true);
  assert.equal(btn.getAttribute('data-dragged'), undefined);

  // Computed cache on real UINode: getComputedStyleBridged keeps reference without re-calling resolveComputedStyle.
  const targetComputed = Object.assign({}, mod.INITIAL_STYLE, { color: 'red' });
  Object.defineProperty(targetComputed, 'important', { value: new Set(), enumerable: false });
  Object.defineProperty(targetComputed, '_inheritsColor', { value: false, enumerable: false });
  const frozenLike = Object.freeze(targetComputed);
  attachComputedCache(btn, { computed: frozenLike, ruleRev: 1, contextSignature: 'ir' });
  let resolveCalls = 0;
  const bridged = getComputedStyleBridged(btn, (n) => { resolveCalls += 1; return resolveComputedStyle(n, []); }, { ruleRev: 1, contextSignature: 'ir' });
  assert.equal(bridged, frozenLike);
  assert.equal(resolveCalls, 0);

  // W3C dispatch directly on real UINode instances' _listeners.
  const evLog = [];
  btn._listeners.set('click', new Set());
  btn._listeners.get('click').add({ handler: () => evLog.push('capture'), capture: true, once: false });
  btn._listeners.get('click').add({ handler: () => evLog.push('bubble'), capture: false, once: false });
  root._listeners.set('click', new Set());
  root._listeners.get('click').add({ handler: () => evLog.push('root-bubble'), capture: false });

  const ev = { type: 'click', bubbles: true, cancelable: true };
  dispatchEventW3C(btn, ev, [root, btn]);
  assert.deepEqual(evLog, ['capture', 'bubble', 'root-bubble']);
});
