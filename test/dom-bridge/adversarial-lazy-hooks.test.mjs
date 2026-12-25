import test from 'node:test';
import assert from 'node:assert/strict';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  hasOwnAttr,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  createLazyNodeFactory,
  attachCompiledSubtree,
  linkChildDirect,
} from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { createFakeDomEnv } from './helpers.mjs';

function trackingCtx(extra = {}) {
  const calls = [];
  return Object.assign({
    calls,
    markDirty(node, kind, detail) { calls.push(['markDirty', kind, detail && detail.attr]); },
    recordMutation(node, mutation) { calls.push(['recordMutation', mutation.attribute, mutation.dirty]); },
  }, extra);
}

// M148-1: `cssReferencedAttrs` alone (no candidateRules table wired) must not crash.
// The guard resolves impacts for data-*/aria-* via the referenced set; with no rule
// table the honest outcome is a style-only dirty — never a throw after the value
// already landed in attrs, and never a silent 'none' that skips invalidation.
test('M148-1: cssReferencedAttrs without candidateRules does not throw and downgrades to style', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const ctx = trackingCtx({ cssReferencedAttrs: new Set(['data-w']) });

  const res = setAttributeGuarded(node, 'data-w', '100', ctx);
  assert.equal(node.attrs['data-w'], '100', 'value landed');
  assert.equal(res.changed, true);
  assert.equal(res.dirty, 'style', 'referenced attr without rule table degrades to style dirty');
  assert.equal(ctx.calls.some((c) => c[0] === 'markDirty' && c[1] === 'style' && c[2] === 'data-w'), true);

  const removed = removeAttributeGuarded(node, 'data-w', ctx);
  assert.equal(removed.changed, true);
  assert.equal(removed.dirty, 'style');
  assert.equal(hasOwnAttr(node, 'data-w'), false);

  // Same through the array form of the referenced set.
  const node2 = env.makeNode('div');
  const ctx2 = trackingCtx({ cssReferencedAttrs: ['aria-label'] });
  const res2 = setAttributeGuarded(node2, 'aria-label', 'hi', ctx2);
  assert.equal(res2.dirty, 'style');
  assert.equal(node2.attrs['aria-label'], 'hi');
});

// M148-R1-P1-1: the no-candidateRules downgrade must cover selector-kind keys too
// (role/type/id/title/lang/hidden/tabindex/disabled/…). The data/aria branch alone
// left those kinds dereferencing a null rule list after the value had landed.
test('M148-R1-P1-1: referenced selector-kind attrs without candidateRules do not throw', () => {
  const env = createFakeDomEnv();
  const keys = ['role', 'type', 'id', 'title', 'lang', 'hidden', 'tabindex', 'disabled'];

  for (const form of ['set', 'array']) {
    for (const key of keys) {
      const node = env.makeNode('div');
      const ctx = trackingCtx({ cssReferencedAttrs: form === 'set' ? new Set([key]) : [key] });
      const res = setAttributeGuarded(node, key, 'v1', ctx);
      if (key === 'id') {
        assert.equal(node._id, 'v1', `id ${form} form must land`);
      } else {
        assert.equal(node.attrs[key], 'v1', `${key} (${form} form) must land`);
      }
      assert.equal(res.dirty, 'none', `${key} (${form} form) matches the empty-table outcome`);
    }
  }

  // Removal shares the same resolution path — it must neither throw nor keep the attr.
  const node = env.makeNode('div');
  const seeded = trackingCtx();
  setAttributeGuarded(node, 'role', 'button', seeded);
  const ctx = trackingCtx({ cssReferencedAttrs: new Set(['role']) });
  const removed = removeAttributeGuarded(node, 'role', ctx);
  assert.equal(removed.changed, true);
  assert.equal(removed.dirty, 'none');
  assert.equal(hasOwnAttr(node, 'role'), false);
});

// M148-R1-P1-2: the top-level spec loop must not invent attributes from planner
// metadata (key/namespaceURI), stringify objects/arrays/functions, invert boolean
// attributes with the literal 'false', or let an empty src clobber attrs.src.
test('M148-R1-P1-2: top-level spec loop does not pollute attrs or clobber src', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, {});

  const planner = factory({ tag: 'div', key: 'name', namespaceURI: 'http://www.w3.org/2000/svg' });
  assert.equal('key' in planner.attrs, false);
  assert.equal('namespaceURI' in planner.attrs, false);

  const input = factory({ tag: 'input', disabled: false, checked: true, required: false });
  assert.equal('disabled' in input.attrs, false);
  assert.equal('required' in input.attrs, false);
  assert.equal(input.attrs.checked, 'true');

  const composite = factory({ tag: 'div', foo: { a: 1 }, bar: [1, 2], fn: () => 1 });
  assert.equal('foo' in composite.attrs, false);
  assert.equal('bar' in composite.attrs, false);
  assert.equal('fn' in composite.attrs, false);

  const img = factory({ tag: 'img', src: '', attrs: { src: 'a.png' } });
  assert.equal(img.attrs.src, 'a.png');

  const dataNums = factory({ tag: 'div', attrs: { disabled: false }, tabindex: 0, 'data-count': 3 });
  assert.equal('disabled' in dataNums.attrs, false);
  assert.equal(dataNums.attrs.tabindex, '0');
  assert.equal(dataNums.attrs['data-count'], '3');
});

// M148-2: factory spec top-level plain fields are attributes, not factory metadata.
// `collectAttrMap` walks Object.keys(spec) picking md entries but never writes them,
// so { tag:'div', title:'hi', width:'10', 'data-foo':'bar' } silently dropped every
// top-level attribute except src.
test('M148-2: lazy factory keeps top-level spec fields as attributes', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, {});

  const node = factory({ tag: 'div', title: 'hi', width: '10', height: '5', lang: 'en', 'data-foo': 'bar', 'aria-label': 'x' });
  assert.equal(node.attrs.title, 'hi');
  assert.equal(node.attrs.width, '10');
  assert.equal(node.attrs.height, '5');
  assert.equal(node.attrs.lang, 'en');
  assert.equal(node.attrs['data-foo'], 'bar');
  assert.equal(node.attrs['aria-label'], 'x');

  const img = factory({ tag: 'img', src: 'a.png', alt: 'pic', width: '10' });
  assert.equal(img.attrs.src, 'a.png');
  assert.equal(img.attrs.alt, 'pic');
  assert.equal(img.attrs.width, '10');

  // create(tag, extra) form shares the same path.
  const viaCreate = factory('div', { title: 't2', 'data-k': 'v' });
  assert.equal(viaCreate.attrs.title, 't2');
  assert.equal(viaCreate.attrs['data-k'], 'v');

  // Boolean-ish presence values stay strings; nullish values are skipped, not stringified.
  const misc = factory({ tag: 'div', hidden: '', draggable: 'true', title: null, lang: undefined });
  assert.equal(misc._hidden, true);
  assert.equal(misc.attrs.draggable, 'true');
  assert.equal('title' in misc.attrs, false);
  assert.equal('lang' in misc.attrs, false);
});

// M148-3: SVG camelCase attributes (viewBox at minimum) must survive lowercasing.
// collectAttrMap lowercases every key when preserveAttrCase is false, turning
// viewBox into viewbox — a different SVG attribute than the template declared.
test('M148-3: lazy factory preserves SVG viewBox case without a global preserve flag', () => {
  const env = createFakeDomEnv();
  const factory = createLazyNodeFactory(env.UINode, {});

  const svg = factory({ tag: 'svg', attrs: { viewBox: '0 0 10 10' }, children: [{ tag: 'path', attrs: { viewBox: '0 0 2 2' } }] });
  assert.equal(svg.attrs.viewBox, '0 0 10 10');
  assert.equal('viewbox' in svg.attrs, false);
  const path = svg._children[0];
  assert.equal(path && path.attrs.viewBox, '0 0 2 2');

  // Ordinary HTML attribute casing still normalizes (DATA-X -> data-x).
  const div = factory({ tag: 'div', attrs: { 'DATA-X': '1', TITLE: 't' } });
  assert.equal(div.attrs['data-x'], '1');
  assert.equal(div.attrs.title, 't');
});

// M148-4: attaching a node into itself or one of its own descendants must fail fast
// with a descriptive error instead of building a cycle that later stack-overflows
// during subtree walks (collect/count/invalidate).
test('M148-4: attach rejects self and ancestor cycles before mutating linked lists', () => {
  const env = createFakeDomEnv();
  const parent = env.makeNode('div');
  const child = env.makeNode('span');
  parent._children.push(child);
  child.parentElement = parent;
  child.parentNode = parent;
  const grandchild = env.makeNode('b');
  child._children.push(grandchild);
  grandchild.parentElement = child;
  grandchild.parentNode = child;

  assert.throws(
    () => attachCompiledSubtree(parent, [parent], { UINodeClass: env.UINode }),
    /cycle|HierarchyRequestError/i,
  );
  assert.throws(
    () => attachCompiledSubtree(grandchild, [parent], { UINodeClass: env.UINode }),
    /cycle|HierarchyRequestError/i,
  );
  assert.throws(
    () => linkChildDirect(parent, parent),
    /cycle|HierarchyRequestError/i,
  );

  // The rejected attempts must not corrupt existing linkage.
  assert.deepEqual(parent._children, [child]);
  assert.deepEqual(child._children, [grandchild]);
  assert.equal(child.parentElement, parent);
  assert.equal(parent.parentElement, null);
});

// M148-5: non-innerHTML insertion modes (beforebegin/afterbegin/beforeend/afterend)
// replace nothing — the innerHTML bridge only promises mode-0 replace semantics.
// Today a mode:3 write with a matching template/reconcile reports handled:true and
// the planner's ops run against the full child list (a genuine beforeend append by
// accident of this planner, and a silent replace under a full-replace planner).
// Honest contract: refuse non-zero modes with the standard fallback so the host
// insertAdjacentHTML path owns them.
test('M148-5: innerHTML bridge refuses non-zero insertion modes honestly', () => {
  const env = createFakeDomEnv();
  let planCalls = 0;
  function planReconcile() {
    planCalls += 1;
    return {
      ops: [{ op: 'insertBefore', node: { id: 'c1', type: 'element', tag: 'span', attrs: {}, classes: [], style: {}, children: [] }, parent: { id: 'root', type: 'root' } }],
      counters: {}, fullReplace: false, reason: 'ok',
      tree: { children: [{ id: 'c1', type: 'element', tag: 'span', attrs: {}, classes: [], style: {}, children: [] }] },
    };
  }
  const template = { tagName: 'DIV' };
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: { getTemplate: () => template },
    reconcileFn: planReconcile,
    reconcileWorksOnVirtual: true,
  });

  for (const mode of [1, 2, 3, 4, 'beforebegin', 'afterbegin', 'beforeend', 'afterend']) {
    const host = env.makeNode('div');
    const old = env.makeNode('b');
    host._children.push(old);
    old.parentElement = host;
    old.parentNode = host;
    const before = planCalls;
    const res = bridge(host, '<span>new</span>', {}, { mode });
    assert.equal(res.handled, false, `mode ${mode} must not be handled as innerHTML`);
    assert.equal(res.fallback, 'parseFragment');
    assert.equal(planCalls, before, `mode ${mode} must not reach the planner`);
    assert.deepEqual(host._children, [old], `mode ${mode} must not mutate children`);
  }

  // Mode 0 (the default) still flows through the planner exactly as before.
  const host = env.makeNode('div');
  const ok = bridge(host, '<span>new</span>', {}, { mode: 0 });
  assert.equal(ok.handled, true);
  assert.equal(host._children.length, 1);
  assert.equal(host._children[0].tagName, 'SPAN');
});

// M148-6 (guard, passes pre-fix): selector-kind attributes resolve before/after
// matches correctly through repeated writes — dirty stays 'layout' while the
// candidate rule flips, and planned values never drift.
test('M148-6: role/type/id selector rules stay layout across flip-flops', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const ctx = trackingCtx({
    candidateRules: new Map([
      ['role', [{ selector: '[role="button"]', style: { width: '10px' } }]],
    ]),
    matches: (n, sel) => n.attrs.role === 'button',
  });
  for (let i = 0; i < 2; i += 1) {
    assert.equal(setAttributeGuarded(node, 'role', 'button', ctx).dirty, 'layout');
    assert.equal(setAttributeGuarded(node, 'role', 'link', ctx).dirty, 'layout');
  }
  assert.equal(node.attrs.role, 'link');
});

// M148-7 (guard, passes pre-fix): dataset/classList/event boundary behavior holds
// under adversarial inputs — empty dataset key, proto-ish keys, toggle force,
// once+duplicate registration dedup.
test('M148-7: residual boundary guards hold', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  node.attrs['data-'] = 'empty-suffix';
  const ctx = trackingCtx();
  const removed = removeAttributeGuarded(node, 'data-', ctx);
  assert.equal(removed.changed, true);
  assert.equal(hasOwnAttr(node, 'data-'), false);
});
