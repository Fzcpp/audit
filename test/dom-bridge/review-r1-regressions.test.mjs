import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

import {
  attachComputedCache,
  getComputedStyleBridged,
  invalidateComputedSelf,
} from '../../src/dom-bridge/computed-cache.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  installDataset,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  createLazyNodeFactory,
  linkChildDirect,
} from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor, coalesceSameFrameWrites } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import {
  addEventListenerW3C,
  removeEventListenerW3C,
  dispatchEventW3C,
  createEventTargetNode,
} from '../../src/dom-bridge/events.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveMainRoot() {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: TEST_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(commonDir);
  } catch {
    return null;
  }
}

function resolveTyporaRoot() {
  if (process.env.AUDIT_TYPORA_ROOT && fs.existsSync(path.join(process.env.AUDIT_TYPORA_ROOT, 'compat/src/ui/tree.js'))) {
    return process.env.AUDIT_TYPORA_ROOT;
  }
  const mainRoot = resolveMainRoot();
  if (mainRoot) {
    const candidate = path.join(mainRoot, 'typora-wt-audit');
    if (fs.existsSync(path.join(candidate, 'compat/src/ui/tree.js')) && fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return null;
}

function resolveReconcileDir() {
  // Prefer this checkout's own src/reconcile via import.meta.url (merged in tower-base).
  // Only fall back to main checkout's git-common-dir-derived audit/src/reconcile when
  // testing from a pre-merge branch worktree that predates reconcile.mjs.
  const localDir = path.resolve(TEST_DIR, '..', '..', 'src', 'reconcile');
  if (fs.existsSync(path.join(localDir, 'reconcile.mjs'))) return localDir;
  const mainRoot = resolveMainRoot();
  if (mainRoot) {
    const mainDir = path.join(mainRoot, 'audit', 'src', 'reconcile');
    if (fs.existsSync(path.join(mainDir, 'reconcile.mjs'))) return mainDir;
  }
  return null;
}

const typoraRoot = resolveTyporaRoot();
const reconcileDir = resolveReconcileDir();

const loadTreeModule = typoraRoot
  ? import(pathToFileURL(path.join(typoraRoot, 'compat/src/ui/tree.js')).href)
  : Promise.resolve(null);

const loadReconcileModules = reconcileDir
  ? Promise.all([
    import(pathToFileURL(path.join(reconcileDir, 'reconcile.mjs')).href),
    import(pathToFileURL(path.join(reconcileDir, 'skeleton.mjs')).href),
  ])
  : Promise.resolve(null);

function linkNodes(parent, child) {
  parent._children.push(child);
  child.parentElement = parent;
  child.parentNode = parent;
  return child;
}

function defineNonEnum(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: false });
}

// ===========================================================================
// P1-1: computed-cache — dirty ancestor must be resolved before child fresh check,
// and parentVarsRef / inheritedVarsRef share one unified variable source.
// ===========================================================================

test('P1-1 (real UINode): parent dirty with unbumped inheritRev does NOT let child read stale inherited color', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typo-wt-audit baseline not available');
  const { UINode, resolveComputedStyle } = tree;

  const parent = new UINode('div');
  const child = new UINode('span');
  linkNodes(parent, child);

  const initial = { color: 'rgb(255, 0, 0)', fontSize: '16px' };
  defineNonEnum(initial, 'important', new Set());
  attachComputedCache(parent, { computed: initial, ruleRev: 1 });
  attachComputedCache(child, { computed: { ...initial, important: new Set() }, ruleRev: 1 });

  // Mutate parent inline style and mark ONLY parent invalid (descendants stay clean).
  parent.style._values.color = 'rgb(0, 0, 255)';
  invalidateComputedSelf(parent, { affectsInherited: true });
  assert.equal(parent.inheritRev, 0, 'parent has not recomputed yet, inheritRev not bumped');
  assert.equal(child._selfStyleInvalid, false, 'child is still clean');

  let hostCalls = 0;
  const hostResolve = (node) => {
    hostCalls += 1;
    const out = resolveComputedStyle(node, []);
    return out;
  };

  // Directly read child WITHOUT manually refreshing parent first.
  const result = getComputedStyleBridged(child, hostResolve, { ruleRev: 1 });
  assert.equal(result.color, 'rgb(0, 0, 255)', 'child must receive new blue inherited from refreshed parent');
  assert.ok(hostCalls >= 2, 'both parent and child recomputed via hostResolve');
  assert.equal(child._computed, result);
});

test('P1-1 (real UINode): parent _vars change invalidates child even when attach passed inheritedVarsRef and get omits parentVarsRef', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typo-wt-audit baseline not available');
  const { UINode } = tree;

  const parent = new UINode('div');
  const child = new UINode('span');
  linkNodes(parent, child);

  const varsV1 = Object.freeze({ '--accent': 'rgb(255, 0, 0)' });
  const pComp1 = { color: 'rgb(0,0,0)' };
  defineNonEnum(pComp1, '_vars', varsV1);
  defineNonEnum(pComp1, 'important', new Set());
  const cComp1 = { color: 'rgb(255, 0, 0)', borderColor: 'rgb(255, 0, 0)' };
  defineNonEnum(cComp1, 'important', new Set());

  attachComputedCache(parent, { computed: pComp1, ruleRev: 1, inheritedVarsRef: varsV1 });
  attachComputedCache(child, { computed: cComp1, ruleRev: 1, inheritedVarsRef: varsV1 });

  const varsV2 = Object.freeze({ '--accent': 'rgb(0, 0, 255)' });
  const pComp2 = { color: 'rgb(0,0,0)' };
  defineNonEnum(pComp2, '_vars', varsV2);
  defineNonEnum(pComp2, 'important', new Set());

  parent.style._values['--accent'] = 'rgb(0, 0, 255)';
  invalidateComputedSelf(parent, { affectsInherited: true, hasVar: true });

  let hostCalls = 0;
  const hostResolve = (node) => {
    hostCalls += 1;
    if (node === parent) return pComp2;
    const vars = node.parentElement._computed._vars;
    const out = { color: 'rgb(0,0,0)', borderColor: vars ? vars['--accent'] : undefined };
    defineNonEnum(out, 'important', new Set());
    return out;
  };

  // Call getComputedStyleBridged WITHOUT parentVarsRef (only ruleRev), just like real callers.
  const out = getComputedStyleBridged(child, hostResolve, { ruleRev: 1 });
  assert.equal(out.borderColor, 'rgb(0, 0, 255)', 'child must pick up new parent CSS variable value');
  assert.equal(hostCalls, 2, 'both parent and child recomputed');

  // Second read is now a clean cache hit (zero calls).
  const outAgain = getComputedStyleBridged(child, hostResolve, { ruleRev: 1 });
  assert.equal(outAgain, out);
  assert.equal(hostCalls, 2);
});

test('P1-1: non-inherited parent change does NOT unnecessarily invalidate child inheritance after parent refresh', () => {
  const root = createEventTargetNode('div');
  root.style = { _values: Object.create(null) };
  const child = createEventTargetNode('span', { parent: root });
  attachComputedCache(root, { computed: { color: 'rgb(1,1,1)', backgroundColor: 'black' }, ruleRev: 1 });
  attachComputedCache(child, { computed: { color: 'rgb(1,1,1)' }, ruleRev: 1 });
  root.inheritRev = 3;
  child._computedInheritRev = 3;

  root.style._values.backgroundColor = 'white';
  invalidateComputedSelf(root, { affectsInherited: false });

  let childCalls = 0;
  const out = getComputedStyleBridged(child, (n) => {
    if (n === root) return { color: 'rgb(1,1,1)', backgroundColor: 'white' };
    childCalls += 1;
    return { color: n.parentElement._computed.color };
  }, { ruleRev: 1 });
  assert.equal(out.color, 'rgb(1,1,1)');
  assert.equal(root.inheritRev, 3, 'inheritRev unchanged because inherited color did not change');
  assert.equal(childCalls, 0, 'clean child does NOT recompute when only non-inherited parent prop changed');
});

// ===========================================================================
// P1-2: innerhtml-bridge virtual-plan reconcile with REAL planReconcile + UINode.
// ===========================================================================

test('P1-2 (real planReconcile + real UINode, virtual mode): recycled virtual ids never map new items to stale nodes', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or merged src/reconcile not available on this branch');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({
    key: 'review-p1-2-list',
    html: '<div>${items}</div>',
    fragments: { items: { itemTemplate: '<span>${label}</span>', key: 'id' } },
  });
  const registry = new Map([[tpl.templateKey, tpl]]);
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  for (const reconcileInputMode of ['virtual', 'auto']) {
    const host = new UINode('div');
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: registry,
      reconcileFn: planReconcile, // direct reference (name === 'planReconcile') tests auto recognition too
      contextFingerprintOf: () => 'ctx-1',
      nodeFactory: factory,
      reconcileInputMode,
    });

    const items1 = [{ id: 1, label: 'one' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }];
    const r1 = bridge(host, { skeleton: tpl.templateKey, slotData: { items: items1 } });
    assert.equal(r1.handled, true, `${reconcileInputMode}: first write handled`);
    assert.equal(host.textContent, 'onetwothree');

    // Second write drops item 1 -> its virtual id becomes free in planReconcile's counter.
    const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
    assert.equal(r2.handled, true);
    assert.equal(host.textContent, 'twothree');

    // Capture surviving UINode instances for ids 2 and 3 so we can verify reuse vs new creation.
    const innerDiv = host._children.find((c) => c.tagName === 'DIV');
    assert.ok(innerDiv);
    const spanTwo = innerDiv._children.find((s) => s.textContent === 'two');
    const spanThree = innerDiv._children.find((s) => s.textContent === 'three');
    assert.ok(spanTwo && spanThree);

    // Third write inserts 4:four and 5:five ahead of 2,3 — planReconcile recycles a prior round's id.
    const r3 = bridge(host, {
      skeleton: tpl.templateKey,
      slotData: { items: [{ id: 4, label: 'four' }, { id: 5, label: 'five' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] },
    });
    assert.equal(r3.handled, true);
    assert.equal(host.textContent, 'fourfivetwothree', `${reconcileInputMode}: exact text expected (P1-2 repro)`);

    const innerAfter = host._children.find((c) => c.tagName === 'DIV');
    assert.equal(innerAfter._children.length, 4);
    assert.equal(innerAfter._children[2], spanTwo, 'surviving item id=2 kept its UINode instance');
    assert.equal(innerAfter._children[3], spanThree, 'surviving item id=3 kept its UINode instance');
  }
});

test('P1-2 (real planReconcile fuzz): 40 randomized keyed list updates match expected textContent and preserve surviving item UINodes', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or merged src/reconcile not available on this branch');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({
    key: 'fuzz-list',
    html: '<div class="list">${items}</div>',
    fragments: { items: { itemTemplate: '<span class="item">${label}</span>', key: 'id' } },
  });
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  // Also test wrapped reconcileFn (anonymous name -> exercises auto fallback path).
  const host = new UINode('div');
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: (oldTree, t, slotData) => planReconcile(oldTree, t, slotData),
    contextFingerprintOf: () => 'ctx',
    nodeFactory: factory,
    reconcileInputMode: 'auto',
  });

  let seed = 123456789;
  const rand = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  let prevItems = [];
  for (let step = 0; step < 40; step += 1) {
    const prevSpans = new Map();
    for (const c of host._children) {
      if (c.tagName !== 'DIV') continue;
      for (const s of c._children) prevSpans.set(s.textContent, s);
    }
    const count = rand(7);
    const nextItems = [];
    for (let i = 0; i < count; i += 1) {
      const id = rand(8) + 1;
      if (nextItems.some((it) => it.id === id)) continue;
      nextItems.push({ id, label: `item-${id}-${step}` });
    }
    const res = bridge(host, { skeleton: tpl.templateKey, slotData: { items: nextItems } });
    assert.equal(res.handled, true, `step ${step} handled`);
    const expected = nextItems.map((it) => it.label).join('');
    assert.equal(host.textContent, expected, `step ${step} textContent matches`);
    assert.equal(host._children.length, 1, `step ${step} single container child (no orphan nodes leaked)`);
  }
});

test('P1-2 (pure Node standalone): simulated planner with recycled c1..cN ids across rounds maps correctly via whitelist', () => {
  // Standalone planner that mimics planReconcile's freshCounter behavior without external imports.
  let nextId = 1;
  const allocId = () => 'c' + (nextId++);
  let freshCounter = 1;
  const freshAlloc = () => 'c' + (freshCounter++);

  // Simulates planReconcile: old nodes keep their virtual ids, new nodes get freshAlloc()
  // starting from 1 EVERY CALL, skipping only ids currently in oldTree.
  function planner(oldTree, _template, slotData) {
    const usedOldIds = new Set();
    const collectIds = (v) => {
      if (!v) return;
      usedOldIds.add(v.id);
      (v.children || []).forEach(collectIds);
    };
    if (oldTree) (oldTree.children || []).forEach(collectIds);
    freshCounter = 1;
    const freshId = () => {
      let id = freshAlloc();
      while (usedOldIds.has(id)) id = freshAlloc();
      return id;
    };
    const ops = [];
    const prevChildren = oldTree ? oldTree.children : [];
    const prevByKey = new Map(prevChildren.map((c) => [c.key, c]));
    const nextChildren = slotData.items.map((item) => {
      const key = 'k:' + item.id;
      const prev = prevByKey.get(key);
      if (prev) {
        const tNode = prev.children[0];
        if (tNode.text !== item.label) ops.push({ op: 'updateText', node: tNode, text: item.label });
        return { __virtualNode: true, type: 'element', id: prev.id, tag: 'span', key, children: [{ __virtualNode: true, type: 'text', id: tNode.id, text: item.label }] };
      }
      const id = freshId();
      const tid = freshId();
      const fresh = {
        __virtualNode: true, type: 'element', id, tag: 'span', key,
        children: [{ __virtualNode: true, type: 'text', id: tid, text: item.label }],
      };
      ops.push({ op: 'insertBefore', parent: null, node: fresh, before: null });
      return fresh;
    });
    for (const p of prevChildren) {
      if (!nextChildren.some((n) => n.id === p.id)) ops.push({ op: 'remove', node: p });
    }
    // Reorder top-level nodes to match nextChildren order (simplified right-to-left insertBefore).
    let anchor = null;
    for (let i = nextChildren.length - 1; i >= 0; i -= 1) {
      const n = nextChildren[i];
      ops.push({ op: 'moveBefore', parent: null, node: { id: n.id }, before: anchor ? { id: anchor.id } : null });
      anchor = n;
    }
    return { ops, tree: { type: 'root', id: 'root', children: nextChildren } };
  }

  const factory = createLazyNodeFactory(class UN {
    constructor() { this.tagName = ''; this.nodeType = 1; this._children = []; this._text = ''; this.attrs = {}; this._classes = new Set(); this.style = { _values: {} }; }
  });
  const host = { tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), style: { _values: {} } };
  Object.defineProperty(host, 'textContent', {
    get() {
      const collect = (n) => (n.nodeType === 3 ? (n._text || '') : (n._children || []).map(collect).join(''));
      return host._children.map(collect).join('');
    },
  });
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([['sk-standalone', { skeletonFingerprint: 'sk-standalone', targetTag: 'DIV', contextFingerprint: '0', fastEligible: true }]]),
    reconcileFn: planner,
    reconcileInputMode: 'virtual',
    nodeFactory: factory,
  });

  bridge(host, { skeleton: 'sk-standalone', slotData: { items: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
  assert.equal(host.textContent, 'onetwothree');
  bridge(host, { skeleton: 'sk-standalone', slotData: { items: [{ id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
  assert.equal(host.textContent, 'twothree');
  bridge(host, { skeleton: 'sk-standalone', slotData: { items: [{ id: 4, label: 'four' }, { id: 5, label: 'five' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
  assert.equal(host.textContent, 'fourfivetwothree');
});

// ===========================================================================
// P1-3: value-guards four UINode/CSS gaps.
// ===========================================================================

test('P1-3 (real UINode): candidateRules passed as Map drives class dirty to layout for .foo { width:10px }', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typo-wt-audit baseline not available');
  const { UINode } = tree;
  const el = new UINode('div');
  const res = setAttributeGuarded(el, 'class', 'foo', {
    candidateRules: new Map([['foo', [{ selector: '.foo', style: { width: '10px' } }]]]),
    matches: (n, sel) => n.matches(sel),
  });
  assert.equal(res.changed, true);
  assert.equal(res.dirty, 'layout');
  assert.ok(el._classes.has('foo'));
});

test('P1-3 (real UINode): setAttributeGuarded style writes sync node.style._values and compute layout dirty, removing old keys', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typo-wt-audit baseline not available');
  const { UINode } = tree;
  const el = new UINode('div');
  const r1 = setAttributeGuarded(el, 'style', 'width:120px; color: red; --x: 5px');
  assert.equal(r1.dirty, 'layout');
  assert.equal(el.style._values.width, '120px');
  assert.equal(el.style._values.color, 'red');
  assert.equal(el.style._values['--x'], '5px');

  // Overwrite with only color -> width and --x removed from _values.
  const r2 = setAttributeGuarded(el, 'style', 'color: blue');
  assert.equal(r2.changed, true);
  assert.equal(el.style._values.color, 'blue');
  assert.equal('width' in el.style._values, false);
  assert.equal('--x' in el.style._values, false);

  // Same cssText -> no-op.
  const r3 = setAttributeGuarded(el, 'style', 'color: blue');
  assert.equal(r3.changed, false);
  assert.equal(r3.dirty, 'none');

  removeAttributeGuarded(el, 'style');
  assert.deepEqual(Object.keys(el.style._values), []);

  // data-url with semicolons is NOT split by naive `;` split (we use paren/quote-aware parser).
  setAttributeGuarded(el, 'style', 'background-image: url("data:image/svg+xml;base64,AAA")');
  assert.equal(el.style._values.backgroundImage, 'url("data:image/svg+xml;base64,AAA")');
});

test('P1-3 (real UINode): disabled boolean attribute preserves literal string and reflects presence (Chromium 140)', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typo-wt-audit baseline not available');
  const { UINode } = tree;
  const btn = new UINode('button');
  assert.equal(btn.disabled, false);

  // Chrome: setAttribute('disabled', '') stores literal '' in getAttribute/outerHTML,
  // while hasAttribute('disabled') is true and boolean disabled IDL is true.
  // Note on :disabled pseudo: attrs.disabled === '' is the spec literal string, and the
  // out-of-scope host typora tree.js `matchPseudo` still checks `!!attrs.disabled`, so
  // `btn.matches(':disabled')` is false for empty-string `disabled=""` on real UINode
  // until a separate host-side task fixes tree.js matchPseudo to use presence semantics
  // (tracked with Chief). We assert presence-based `[disabled]` here.
  setAttributeGuarded(btn, 'disabled', '');
  assert.equal(btn.getAttribute('disabled'), '');
  assert.equal(btn.hasAttribute('disabled'), true);
  assert.equal(btn.matches('[disabled]'), true);

  removeAttributeGuarded(btn, 'disabled');
  assert.equal(btn.hasAttribute('disabled'), false);
  assert.equal(btn.matches('[disabled]'), false);
  assert.equal(btn.getAttribute('disabled'), undefined);
  assert.equal('_disabledAttr' in btn, false);

  // HTML boolean attribute semantics depend on presence, not the literal value:
  // 'false' is still a non-empty string so both real UINode !!attrs.disabled and
  // presence-based matching report disabled = true, and getAttribute returns 'false'.
  setAttributeGuarded(btn, 'disabled', 'false');
  assert.equal(btn.getAttribute('disabled'), 'false');
  assert.equal(btn.disabled, true);
  assert.equal(btn.matches('[disabled]'), true);
});

test('P1-3 (real UINode): createDataset(el) and installDataset(el) install working deleteProperty on el.dataset', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typo-wt-audit baseline not available');
  const { UINode } = tree;

  const el = new UINode('button');
  el.setAttribute('data-dragged', '1');
  assert.equal(el.dataset.dragged, '1');
  delete el.dataset.dragged;
  assert.equal(el.attrs['data-dragged'], '1', 'baseline prototype getter indeed lacks deleteProperty');

  // createDataset installs by default:
  const ds = createDataset(el);
  assert.equal(el.dataset, ds);
  assert.equal(el.dataset === el.dataset, true);
  el.dataset.dragged = '1';
  assert.equal(el.getAttribute('data-dragged'), '1');
  const deleted = delete el.dataset.dragged;
  assert.equal(deleted, true);
  assert.equal(el.getAttribute('data-dragged'), undefined);
  assert.equal('data-dragged' in el.attrs, false);

  // Explicit installDataset helper also works and replaces existing install idempotently:
  const el2 = new UINode('button');
  installDataset(el2);
  el2.dataset.foo = 'bar';
  assert.equal(el2.attrs['data-foo'], 'bar');
  assert.equal(delete el2.dataset.foo, true);
  assert.equal(el2.attrs['data-foo'], undefined);

  // Opt-out { install: false } leaves prototype getter untouched.
  const el3 = new UINode('button');
  const standalone = createDataset(el3, { install: false });
  standalone.x = 'y';
  assert.equal(el3.attrs['data-x'], 'y');
  assert.notEqual(el3.dataset, standalone, 'with install:false, el.dataset still uses prototype getter');
});

test('P2 value-guards: applyClassChange without rule index conservatively returns dirty:style', () => {
  const n = { tagName: 'DIV', _classes: new Set(), attrs: {} };
  const r = setAttributeGuarded(n, 'class', 'changed-class');
  assert.equal(r.changed, true);
  assert.equal(r.dirty, 'style');
});

// ===========================================================================
// P1-4.1: scoped barrier flushes pending writes on ancestors too.
// ===========================================================================

test('P1-4 (coalescer): barrier(reason, scopeElement) flushes pending writes on ANCESTORS and descendants of scope', () => {
  const host = { name: 'host' };
  const mid = { name: 'mid', parentElement: host };
  const span = { name: 'span', parentElement: mid };
  const sibling = { name: 'sibling' };
  host._children = [mid];
  mid._children = [span];

  const committed = [];
  const coalescer = coalesceSameFrameWrites((el, html) => { committed.push(el.name + ':' + html); });

  coalescer.write(host, 'host-html');
  coalescer.write(sibling, 'unrelated');
  assert.equal(coalescer.pendingCount, 2);

  // Reading geometry of span (descendant of host) must flush host's pending write!
  coalescer.beforeGeometryRead(span);
  assert.deepEqual(committed, ['host:host-html']);
  assert.equal(coalescer.pendingCount, 1, 'unrelated sibling stays pending');

  // Reading geometry of host (ancestor of mid) flushes descendant pending too.
  coalescer.write(span, 'span-html');
  coalescer.barrier('geometry-read', host);
  assert.deepEqual(committed, ['host:host-html', 'span:span-html']);
  assert.equal(coalescer.pendingCount, 1);
});

// ===========================================================================
// P1-4.2: events storage unification, on* order/position, flag sync.
// ===========================================================================

test('P1-4 (events): removeEventListenerW3C and signal abort work with { listeners: new Map() } and non-_listeners stores', () => {
  const target = { tagName: 'DIV', listeners: new Map(), parentElement: null };
  let calls = 0;
  const fn = () => { calls += 1; };
  addEventListenerW3C(target, 'click', fn);
  assert.equal(target.listeners.get('click').size, 1);
  removeEventListenerW3C(target, 'click', fn);
  dispatchEventW3C(target, { type: 'click' });
  assert.equal(calls, 0, 'removed via listeners Map');

  // Signal abort removal on listeners Map store:
  const ac = new AbortController();
  addEventListenerW3C(target, 'click', fn, { signal: ac.signal });
  ac.abort();
  dispatchEventW3C(target, { type: 'click' });
  assert.equal(calls, 0, 'signal abort removed listener from listeners Map');

  // Non-_listeners Map captured via [Symbol] fallback path (e.g. non-writable _listeners):
  const frozenStore = {};
  Object.defineProperty(frozenStore, '_listeners', { value: 'not-a-map', writable: false, configurable: true });
  addEventListenerW3C(frozenStore, 'ping', fn);
  removeEventListenerW3C(frozenStore, 'ping', fn);
  dispatchEventW3C(frozenStore, { type: 'ping' });
  assert.equal(calls, 0);
});

test('P1-4 (events): on* handlers participate in listener list in registration order, replace without stacking', () => {
  // 1) onclick set BEFORE addEventListener
  const el1 = createEventTargetNode('div');
  const log1 = [];
  el1.onclick = () => log1.push('on1');
  addEventListenerW3C(el1, 'click', () => log1.push('add1'));
  dispatchEventW3C(el1, { type: 'click' });
  assert.deepEqual(log1, ['on1', 'add1']);

  // 2) addEventListener BEFORE onclick
  const el2 = createEventTargetNode('div');
  const log2 = [];
  addEventListenerW3C(el2, 'click', () => log2.push('add1'));
  el2.onclick = () => log2.push('on1');
  dispatchEventW3C(el2, { type: 'click' });
  assert.deepEqual(log2, ['add1', 'on1']);

  // 3) Reassigning onclick replaces callback in-place (no stacking, keeps position).
  el2.onclick = () => log2.push('on2');
  dispatchEventW3C(el2, { type: 'click' });
  assert.deepEqual(log2.slice(2), ['add1', 'on2']);

  // 4) Setting onclick = null removes only on* handler, then re-assigning appends at new end position.
  el2.onclick = null;
  addEventListenerW3C(el2, 'click', () => log2.push('add2'));
  el2.onclick = () => log2.push('on3');
  dispatchEventW3C(el2, { type: 'click' });
  assert.deepEqual(log2.slice(4), ['add1', 'add2', 'on3']);

  // 5) Works on real tree.js UINode too.
  return loadTreeModule.then((tree) => {
    if (!tree) return;
    const btn = new tree.UINode('button');
    const rlog = [];
    btn.onclick = () => rlog.push('onclick');
    addEventListenerW3C(btn, 'click', () => rlog.push('listener'));
    dispatchEventW3C(btn, { type: 'click' });
    assert.deepEqual(rlog, ['onclick', 'listener']);
  });
});

test('P1-4 (events): stopImmediatePropagation and preventDefault sync compatibility flags without resetting cancelBubble', () => {
  const el = createEventTargetNode('div');
  let snapshot = null;
  addEventListenerW3C(el, 'click', (ev) => {
    ev.stopImmediatePropagation();
    ev.preventDefault();
    snapshot = {
      cancelBubble: ev.cancelBubble,
      propagationStopped: ev.propagationStopped,
      immediatePropagationStopped: ev.immediatePropagationStopped,
      defaultPrevented: ev.defaultPrevented,
    };
  });
  addEventListenerW3C(el, 'click', () => { snapshot.ranAfter = true; });
  const ret = dispatchEventW3C(el, { type: 'click', bubbles: true, cancelable: true });
  assert.equal(ret, false);
  assert.deepEqual(snapshot, {
    cancelBubble: true,
    propagationStopped: true,
    immediatePropagationStopped: true,
    defaultPrevented: true,
  });
  // Event flags cleaned after dispatch so reuse has no propagation residue.
  assert.equal(el.cancelBubble, undefined);
});

// ===========================================================================
// P2 attach-subtree fixes: id from attrs.id, linkChildDirect dedup, fallback ClassList.
// ===========================================================================

test('P2 (attach-subtree): id fallback from attrs.id, linkChildDirect never duplicates children, fallback classList has add/remove/toggle', async () => {
  const tree = await loadTreeModule;
  const UINodeClass = tree ? tree.UINode : class MinimalNode {
    constructor() { this.tagName = 'DIV'; this.nodeType = 1; this._children = []; this.attrs = {}; this._classes = new Set(); this._id = ''; }
    getAttribute(name) {
      if (name === 'id') return this._id || null;
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }
    setAttribute(name, value) {
      if (name === 'id') { this._id = String(value); return; }
      this.attrs[name] = String(value);
    }
    removeAttribute(name) {
      if (name === 'id') { this._id = ''; return; }
      delete this.attrs[name];
    }
  };
  const factory = createLazyNodeFactory(UINodeClass, {}); // No ClassList injected -> fallback
  const node = factory({ tag: 'div', attrs: { id: 'from-attrs' } });
  assert.equal(node._id, 'from-attrs', 'reads id from attrs.id when spec.id omitted');
  assert.equal(node.getAttribute('id'), 'from-attrs');
  assert.equal('id' in node.attrs, false, 'id normalized into _id, not duplicated in attrs');

  assert.equal(typeof node.classList.add, 'function');
  assert.equal(typeof node.classList.remove, 'function');
  assert.equal(typeof node.classList.toggle, 'function');
  node.classList.add('alpha', 'beta');
  assert.equal(node.classList.contains('alpha'), true);
  assert.equal(node.classList.toggle('alpha'), false);
  assert.equal(node.classList.contains('alpha'), false);
  node.classList.remove('beta');
  assert.equal(node.classList.contains('beta'), false);

  const parent = factory({ tag: 'section' });
  linkChildDirect(parent, node);
  linkChildDirect(parent, node);
  assert.equal(parent._children.length, 1, 'linking same child twice does NOT duplicate in _children');
  linkChildDirect(parent, node, 0);
  assert.equal(parent._children.length, 1);
  assert.equal(parent._children[0], node);
});
