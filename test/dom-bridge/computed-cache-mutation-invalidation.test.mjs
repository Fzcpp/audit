// M1286 — computed-cache invalidation on target class/id/style/attribute and
// ancestor inherited/custom-property changes.
// Pure Node, self-contained element stubs matching the dom-bridge caller node
// shape (helpers.mjs FakeUINode / attach-subtree lazy UINode fields). No
// browser, no shared fixture edits.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachComputedCache,
  checkComputedFreshness,
  getComputedStyleBridged,
  invalidateComputedScoped,
  invalidateComputedSelf,
  isComputedCacheStale,
} from '../../src/dom-bridge/computed-cache.mjs';

function makeStyle(node) {
  return {
    node,
    _values: Object.create(null),
  };
}

function makeClassList(node) {
  return {
    node,
    add(...names) {
      for (const n of names) node._classes.add(String(n));
    },
    remove(...names) {
      for (const n of names) node._classes.delete(String(n));
    },
    contains(name) {
      return node._classes.has(String(name));
    },
    toggle(name, force) {
      const on = force === undefined ? !node._classes.has(String(name)) : !!force;
      if (on) node._classes.add(String(name));
      else node._classes.delete(String(name));
      return on;
    },
    get value() {
      return Array.from(node._classes).join(' ');
    },
    set value(v) {
      node._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
    },
  };
}

function makeNode(tag = 'div', init = {}) {
  const node = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    _id: '',
    attrs: {},
    data: {},
    _classes: new Set(),
    _children: [],
    parentElement: null,
    parentNode: null,
    _text: '',
    _hidden: false,
    _focused: false,
    _focusVisible: false,
    dirty: { layout: true, paint: true },
    layout: { x: 0, y: 0, w: 0, h: 0 },
    _listeners: new Map(),
    _computed: null,
    _computedStale: null,
    _computedTouched: false,
    inheritRev: 0,
    _selfStyleInvalid: false,
    _computedInvalid: false,
  };
  node.style = makeStyle(node);
  node.classList = makeClassList(node);
  for (const [k, v] of Object.entries(init)) {
    if (k === 'classes') {
      for (const token of v) node._classes.add(token);
    } else if (k === 'style') {
      for (const [sk, sv] of Object.entries(v)) node.style._values[sk] = sv;
    } else if (k === 'attrs') {
      for (const [ak, av] of Object.entries(v)) node.attrs[ak] = av;
    } else if (k === 'id') {
      node._id = v;
    } else {
      node[k] = v;
    }
  }
  return node;
}

function link(parent, child) {
  parent._children.push(child);
  child.parentElement = parent;
  child.parentNode = parent;
  return child;
}

// Host resolver modeling typora's cascade: reads live node state rather than
// cached `_computed`, so a stale cache hit is observable as an old value.
function liveHostResolver(node) {
  const classes = node._classes;
  const values = node.style && node.style._values ? node.style._values : {};
  const display = node._hidden === true
    || classes.has('hidden')
    || Object.prototype.hasOwnProperty.call(node.attrs, 'hidden')
    ? 'none'
    : (values.display || 'block');
  const idColor = node._id === 'danger' ? 'rgb(255, 0, 0)' : 'rgb(0, 0, 0)';
  const color = classes.has('dark') ? 'rgb(255, 255, 255)' : (values.color || idColor);
  const vars = Object.create(null);
  for (const key of Object.keys(values)) {
    if (key.startsWith('--')) vars[key] = values[key];
  }
  const parent = node.parentElement;
  const parentComputed = parent ? parent._computed : null;
  const parentVars = parentComputed && parentComputed._vars ? parentComputed._vars : null;
  const inheritedColor = parentComputed ? parentComputed.color : color;
  const inheritedVar = parentVars && parentVars['--accent'] !== undefined
    ? parentVars['--accent']
    : 'var-default';
  const out = {
    display,
    color: parentComputed ? inheritedColor : color,
    borderColor: parent ? inheritedVar : (vars['--accent'] || 'var-default'),
    fontWeight: classes.has('bold') ? '700' : '400',
    opacity: values.opacity || '1',
  };
  Object.defineProperty(out, '_vars', { value: vars, enumerable: false, configurable: true });
  Object.defineProperty(out, 'important', { value: new Set(), enumerable: false, configurable: true });
  Object.defineProperty(out, '_inheritsColor', { value: false, enumerable: false, configurable: true });
  return out;
}

test('M1286-1: unchanged element hits the cache on repeated getComputedStyleBridged with zero host calls', () => {
  const node = makeNode('div', { classes: ['card'], id: 'main', attrs: { 'data-x': '1' }, style: { display: 'block' } });
  const initial = liveHostResolver(node);
  const opts = { contextSignature: 'ctx-1', ruleRev: 4, mediaEpoch: 1, containerEpoch: 1 };
  attachComputedCache(node, { computed: initial, ...opts });

  let hostCalls = 0;
  const host = (n) => { hostCalls += 1; return liveHostResolver(n); };

  const first = getComputedStyleBridged(node, host, opts);
  const second = getComputedStyleBridged(node, host, opts);
  const third = getComputedStyleBridged(node, host, opts);
  assert.equal(first, initial, 'clean pre-attached computed is served verbatim');
  assert.equal(second, first);
  assert.equal(third, first);
  assert.equal(hostCalls, 0, 'unchanged element must not recompute');
  assert.equal(isComputedCacheStale(node, opts), false);

  // After a real recompute the next unchanged get is still a cache hit.
  node._selfStyleInvalid = true;
  const recomputed = getComputedStyleBridged(node, host, opts);
  assert.equal(hostCalls, 1);
  const again = getComputedStyleBridged(node, host, opts);
  assert.equal(again, recomputed);
  assert.equal(hostCalls, 1);
});

test('M1286-2a: target class mutation (hidden class) invalidates the entry on next get', () => {
  const node = makeNode('div', { classes: ['card'], style: { display: 'block' } });
  const initial = liveHostResolver(node);
  const opts = { contextSignature: 'ctx-1', ruleRev: 2, mediaEpoch: 1, containerEpoch: 1 };
  attachComputedCache(node, { computed: initial, ...opts });
  assert.equal(initial.display, 'block');

  let hostCalls = 0;
  const host = (n) => { hostCalls += 1; return liveHostResolver(n); };

  assert.equal(getComputedStyleBridged(node, host, opts).display, 'block');
  assert.equal(hostCalls, 0);

  // Direct host/lazy-factory mutation without an explicit invalidate call.
  node._classes.add('hidden');
  const afterHide = getComputedStyleBridged(node, host, opts);
  assert.equal(hostCalls, 1, 'class change must force recompute');
  assert.equal(afterHide.display, 'none', 'hidden element must not stay computed as visible');

  // Removing the class again is also observed.
  node._classes.delete('hidden');
  const afterShow = getComputedStyleBridged(node, host, opts);
  assert.equal(hostCalls, 2);
  assert.equal(afterShow.display, 'block');

  // Second read after re-settle is a clean cache hit.
  assert.equal(getComputedStyleBridged(node, host, opts), afterShow);
  assert.equal(hostCalls, 2);
});

test('M1286-2b: target inline style, id and attribute mutations invalidate the entry', () => {
  const opts = { contextSignature: 'ctx-1', ruleRev: 2, mediaEpoch: 1, containerEpoch: 1 };

  // Inline style change (display none) — hidden via style.
  {
    const node = makeNode('div', { style: { display: 'block' } });
    attachComputedCache(node, { computed: liveHostResolver(node), ...opts });
    let calls = 0;
    const host = (n) => { calls += 1; return liveHostResolver(n); };
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'block');

    node.style._values.display = 'none';
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'none');
    assert.equal(calls, 1);
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'none');
    assert.equal(calls, 1, 'repeat read after style recompute hits cache');
  }

  // id change selects a different rule.
  {
    const node = makeNode('div', { id: 'safe' });
    attachComputedCache(node, { computed: liveHostResolver(node), ...opts });
    let calls = 0;
    const host = (n) => { calls += 1; return liveHostResolver(n); };
    assert.equal(getComputedStyleBridged(node, host, opts).color, 'rgb(0, 0, 0)');

    node._id = 'danger';
    assert.equal(getComputedStyleBridged(node, host, opts).color, 'rgb(255, 0, 0)');
    assert.equal(calls, 1);
  }

  // Attribute change (hidden attribute) — hidden via attribute.
  {
    const node = makeNode('div', { attrs: { role: 'button' } });
    attachComputedCache(node, { computed: liveHostResolver(node), ...opts });
    let calls = 0;
    const host = (n) => { calls += 1; return liveHostResolver(n); };
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'block');

    node.attrs.hidden = '';
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'none');
    assert.equal(calls, 1);

    delete node.attrs.hidden;
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'block');
    assert.equal(calls, 2);

    // data-* attribute change (e.g. setAttributeGuarded style path) also invalidates.
    node.attrs['data-state'] = 'open';
    getComputedStyleBridged(node, host, opts);
    assert.equal(calls, 3);
  }

  // `_hidden` flag change (property setter path) also invalidates.
  {
    const node = makeNode('div');
    attachComputedCache(node, { computed: liveHostResolver(node), ...opts });
    let calls = 0;
    const host = (n) => { calls += 1; return liveHostResolver(n); };
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'block');
    node._hidden = true;
    assert.equal(getComputedStyleBridged(node, host, opts).display, 'none');
    assert.equal(calls, 1);
  }
});

test('M1286-3a: ancestor class/style/--x mutation refreshes inherited and custom-property values for descendants', () => {
  const opts = { contextSignature: 'ctx-1', ruleRev: 3, mediaEpoch: 1, containerEpoch: 1 };
  const parent = makeNode('section', { classes: ['theme-light'], style: { '--accent': 'red', color: 'rgb(0, 0, 0)' } });
  const child = link(parent, makeNode('span', { style: { '--accent': 'self' } }));

  const parentV0 = liveHostResolver(parent);
  attachComputedCache(parent, { computed: parentV0, inheritedVarsRef: null, ...opts });
  const childV0 = liveHostResolver(child);
  attachComputedCache(child, { computed: childV0, inheritedVarsRef: parentV0._vars, ...opts });

  let parentCalls = 0;
  let childCalls = 0;
  const host = (n) => {
    if (n === parent) { parentCalls += 1; return liveHostResolver(parent); }
    childCalls += 1;
    return liveHostResolver(child);
  };

  const first = getComputedStyleBridged(child, host, opts);
  assert.equal(first.color, 'rgb(0, 0, 0)');
  assert.equal(first.borderColor, 'red');
  assert.equal(parentCalls, 0);
  assert.equal(childCalls, 0);

  // Change inherited color + custom property directly on the ancestor without
  // calling invalidateComputedSelf (class toggle + inline --accent write).
  parent._classes.add('dark');
  parent.style._values['--accent'] = 'blue';

  const second = getComputedStyleBridged(child, host, opts);
  assert.equal(parentCalls, 1, 'ancestor must be re-resolved before child freshness check');
  assert.equal(childCalls, 1, 'child must recompute stale inherited values');
  assert.equal(second.color, 'rgb(255, 255, 255)', 'inherited color must follow ancestor class change');
  assert.equal(second.borderColor, 'blue', 'inherited custom property must follow ancestor --accent change');

  // Unchanged repeat read is a clean cache hit for both nodes.
  const third = getComputedStyleBridged(child, host, opts);
  assert.equal(third, second);
  assert.equal(parentCalls, 1);
  assert.equal(childCalls, 1);
});

test('M1286-3b: explicit ancestor invalidation and media epoch changes never serve stale values', () => {
  const opts = { contextSignature: 'ctx-1', ruleRev: 3, mediaEpoch: 1, containerEpoch: 1 };
  const parent = makeNode('section', { classes: ['theme-light'], style: { '--accent': 'red', color: 'rgb(0, 0, 0)' } });
  const child = link(parent, makeNode('span'));
  const parentV0 = liveHostResolver(parent);
  attachComputedCache(parent, { computed: parentV0, inheritedVarsRef: null, ...opts });
  const childV0 = liveHostResolver(child);
  attachComputedCache(child, { computed: childV0, inheritedVarsRef: parentV0._vars, ...opts });

  let calls = 0;
  const host = (n) => { calls += 1; return liveHostResolver(n); };
  assert.equal(getComputedStyleBridged(child, host, opts).color, 'rgb(0, 0, 0)');
  assert.equal(calls, 0);

  // Existing host-driven invalidation contract still works (ancestor dirty flag).
  parent.style._values.color = 'rgb(1, 2, 3)';
  parent._classes.add('dark');
  invalidateComputedSelf(parent, { affectsInherited: true, hasVar: true });
  const afterInvalidate = getComputedStyleBridged(child, host, opts);
  assert.equal(afterInvalidate.color, 'rgb(255, 255, 255)');
  assert.equal(calls, 2, 'parent and child each recomputed exactly once');

  // Viewport/media epoch change: matching stamps recompute at epoch 2.
  const mediaOpts = { ...opts, mediaEpoch: 2 };
  let mediaCalls = 0;
  const mediaHost = (n) => {
    mediaCalls += 1;
    const out = liveHostResolver(n);
    if (n === child) out.display = 'grid';
    return out;
  };
  const atEpoch2 = getComputedStyleBridged(child, mediaHost, mediaOpts);
  assert.ok(mediaCalls >= 1, 'mediaEpoch mismatch must recompute');
  assert.equal(atEpoch2.display, 'grid', 'epoch-2 read serves fresh values');
  const settledCalls = mediaCalls;
  assert.equal(getComputedStyleBridged(child, mediaHost, mediaOpts), atEpoch2);
  assert.equal(mediaCalls, settledCalls, 'repeat epoch-2 read hits cache');
});

test('M1286-4: invalidate-all clears stale entries lazily and node metadata stays bounded across mutations', () => {
  const opts = { contextSignature: 'ctx-1', ruleRev: 5, mediaEpoch: 1, containerEpoch: 1 };
  const root = makeNode('div', { classes: ['root'], style: { display: 'block' } });
  const a = link(root, makeNode('section', { classes: ['a'] }));
  const b = link(root, makeNode('span', { classes: ['b'] }));
  const all = [root, a, b];
  for (const n of all) {
    attachComputedCache(n, { computed: liveHostResolver(n), ...opts });
  }

  let calls = 0;
  const host = (n) => { calls += 1; return liveHostResolver(n); };
  assert.equal(getComputedStyleBridged(a, host, opts).display, 'block');
  assert.equal(calls, 0);

  // Scoped invalidation with no narrowing = invalidate all cached entries.
  const res = invalidateComputedScoped(root, { reason: 'all', affectsInherited: true });
  assert.equal(res.invalidated, 3);
  for (const n of all) {
    assert.equal(checkComputedFreshness(n, opts).fresh, false, 'every cached node is marked stale');
    assert.notEqual(n._computed, null, 'entries stay lazily referenceable (not nulled)');
  }

  const freshRoot = getComputedStyleBridged(root, host, opts);
  const freshA = getComputedStyleBridged(a, host, opts);
  const freshB = getComputedStyleBridged(b, host, opts);
  assert.equal(calls, 3, 'invalidate-all forces one recompute per cached node on read');
  assert.equal(freshRoot.display, 'block');
  assert.equal(freshA.display, 'block');
  assert.equal(freshB.display, 'block');
  for (const n of all) assert.equal(isComputedCacheStale(n, opts), false, 'fresh again after read');

  // Repeated style/class mutation + read cycles must not accumulate metadata:
  // node-local cache state stays a fixed set of stamp fields.
  const keyCount = Object.keys(a).length;
  a._classes.add('x');
  getComputedStyleBridged(a, host, opts);
  a.style._values.opacity = '0.5';
  getComputedStyleBridged(a, host, opts);
  a._id = 'changed';
  getComputedStyleBridged(a, host, opts);
  const computedShape = Object.keys(a._computed).sort();
  for (let i = 0; i < 50; i += 1) {
    a.style._values.display = i % 2 === 0 ? 'none' : 'block';
    getComputedStyleBridged(a, host, opts);
  }
  assert.equal(Object.keys(a).length, keyCount, 'no per-mutation keys/arrays accumulate on the node');
  assert.deepEqual(Object.keys(a._computed).sort(), computedShape, 'recomputed bag keeps a fixed shape');
  assert.deepEqual(Object.keys(a.style._values).sort(), ['display', 'opacity'], 'style bag only holds written props');
  assert.equal(Array.isArray(a._computedMeta), false);
});
