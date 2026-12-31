// M1124 invariant hardening for the hit-test oracle (canonical src/air-input/hit-test.mjs).
// These tests pin the safe-read / bounded-traversal contract the module header
// already promises ("绝不抛错穿透"), plus bounded behavior for cyclic,
// shared, deep and mutating child lists. Several cases fail on the
// unhardened implementation; the guards (valid behavior preserved) pass on both.
import test from 'node:test';
import assert from 'node:assert/strict';

import { collectHitElementsAtPoint, readViewportSize } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { abi5HitCore, attachHitCore } from './hit-core-fixture.mjs';

const BOX = { x: 0, y: 0, width: 100, height: 100 };

function docOf(root) {
  return { documentElement: root };
}
function el(name, box, opts = {}) {
  const n = {
    nodeType: 1,
    _tagLower: 'div',
    tagName: 'DIV',
    name,
    childNodes: [],
    style: opts.style || {},
  };
  if (box) n._layoutRect = () => box;
  if (opts.attrs) n._attrs = opts.attrs;
  if (opts.layoutRect) n._layoutRect = opts.layoutRect;
  return n;
}
const names = (hits) => hits.map((n) => n.name);

// ---------- guards: valid behavior preserved ----------

test('guard: plain nested hit order is unchanged', () => {
  const root = el('root', BOX);
  const child = el('child', BOX);
  root.childNodes = [child];
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, 10)), ['child', 'root']);
});

test('guard: -0 point coordinates behave like 0', () => {
  const root = el('root', BOX);
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), -0, 10)), ['root']);
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, -0)), ['root']);
});

test('guard: real document elementFromPoint still works', () => {
  const core = abi5HitCore();
  assert.equal(core.exports.air_core_abi_version(), 5, 'fixture core must be unified core ABI 5');
  assert.equal(core.exports.air_hit_abi_version(), 1, 'fixture core must expose the hit kernel ABI');
  const map = new Map();
  const d = createVirtualDocument();
  attachHitCore(d);
  d._layoutProvider = (node) => map.get(node) ?? null;
  d.body.innerHTML = '<div id="a"><span id="b"></span></div>';
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  map.set(a, BOX);
  map.set(b, BOX);
  assert.equal(d.elementFromPoint(10, 10), b);
  assert.deepEqual(d.elementsFromPoint(10, 10), [b, a]);
});

test('guard: string style display/visibility/pointer-events still parsed', () => {
  const hidden = el('hidden', BOX, { style: { display: 'none' } });
  assert.deepEqual(collectHitElementsAtPoint(docOf(hidden), 10, 10), []);
  const peNone = el('peNone', BOX, { style: { pointerEvents: 'none' } });
  assert.deepEqual(collectHitElementsAtPoint(docOf(peNone), 10, 10), []);
  const visHidden = el('visHidden', BOX, { style: { visibility: 'hidden' } });
  assert.deepEqual(collectHitElementsAtPoint(docOf(visHidden), 10, 10), []);
});

// ---------- hostile coercion must degrade per-field, not abort whole style ----------

test('hostile throwing-toString visibility + pointer-events:none => not hit', () => {
  const hostile = { toString() { throw new Error('boom'); } };
  const root = el('root', BOX, { style: { visibility: hostile, pointerEvents: 'none' } });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 10, 10), []);
});

test('hostile throwing-toString display + valid pointer-events:none => not hit', () => {
  const hostile = { toString() { throw new Error('boom'); } };
  const root = el('root', BOX, { style: { display: hostile, pointerEvents: 'none' } });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 10, 10), []);
});

test('hostile throwing-toString position does not abort z/overflow parsing', () => {
  const hostile = { toString() { throw new Error('boom'); } };
  // pointer-events:none must still be honored even though position is hostile.
  const root = el('root', BOX, {
    style: { position: hostile, pointerEvents: 'none' },
  });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 10, 10), []);
});

test('hostile overflow value does not abort pointer-events:none parsing', () => {
  const hostile = { toString() { throw new Error('boom'); } };
  const root = el('root', BOX, {
    style: { overflowX: hostile, pointerEvents: 'none' },
  });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 10, 10), []);
});

test('Symbol style values degrade without throwing', () => {
  const root = el('root', BOX, {
    style: {
      visibility: Symbol('v'),
      display: Symbol('d'),
      pointerEvents: 'none',
    },
  });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 10, 10), []);
});

// ---------- rect overflow ----------

test('rect with derived width overflow (left=-1e308,right=1e308) is a miss', () => {
  const root = el('root', null, {
    layoutRect: () => ({ left: -1e308, right: 1e308, top: 0, bottom: 10 }),
  });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 0, 5), []);
});

test('rect with derived height overflow (top=-1e308,bottom=1e308) is a miss', () => {
  const root = el('root', null, {
    layoutRect: () => ({ left: 0, right: 10, top: -1e308, bottom: 1e308 }),
  });
  assert.deepEqual(collectHitElementsAtPoint(docOf(root), 5, 0), []);
});

// ---------- traversal: cycles, sharing, depth, mutation ----------

test('self-referential child list still hits the element exactly once', () => {
  const root = el('root', BOX);
  root.childNodes = [root];
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, 10)), ['root']);
});

test('two-node cycle terminates and hits the covering node', () => {
  const a = el('a', null);
  const b = el('b', BOX);
  a.childNodes = [b];
  b.childNodes = [a];
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(a), 10, 10)), ['b']);
});

test('shared subtree is visited once (no duplicate hits)', () => {
  const root = el('root', null);
  const shared = el('shared', BOX);
  root.childNodes = [shared, shared];
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, 10)), ['shared']);
});

test('removal during iteration does not drop later siblings (snapshot)', () => {
  const root = el('root', null);
  const a = el('a', BOX);
  const b = el('b', BOX);
  const c = el('c', BOX);
  a._layoutRect = () => {
    const i = root.childNodes.indexOf(b);
    if (i >= 0) root.childNodes.splice(i, 1);
    return BOX;
  };
  root.childNodes = [a, b, c];
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, 10)), ['c', 'b', 'a']);
});

test('deep chain beyond the defensive depth cap does not stack-overflow and stays fast', () => {
  const depth = 5000;
  const root = el('n0', null);
  let cur = root;
  for (let i = 1; i < depth; i += 1) {
    const next = el('n' + i, i === depth - 1 ? BOX : null);
    cur.childNodes = [next];
    cur = next;
  }
  const t0 = Date.now();
  const hits = collectHitElementsAtPoint(docOf(root), 10, 10);
  const elapsed = Date.now() - t0;
  // Defensive cap: a 5000-deep chain is truncated far above any real UI nesting.
  assert.deepEqual(hits, []);
  assert.ok(elapsed < 5000, `deep chain took ${elapsed}ms`);
});

test('moderate depth (inside the cap) still hits the leaf', () => {
  const depth = 100;
  const root = el('n0', null);
  let cur = root;
  for (let i = 1; i < depth; i += 1) {
    const next = el('n' + i, i === depth - 1 ? BOX : null);
    cur.childNodes = [next];
    cur = next;
  }
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, 10)), ['n99']);
});

// ---------- viewport: hostile getter must not abort later candidates ----------

test('readViewportSize skips a throwing _viewport getter', () => {
  const doc = {};
  Object.defineProperty(doc, '_viewport', {
    get() { throw new Error('hostile'); },
  });
  doc.viewport = { width: 800, height: 600 };
  assert.deepEqual(readViewportSize(doc), { width: 800, height: 600 });
});

// ---------- round-1 review regressions: breadth cap + cross-context sharing ----------

test('flat sibling list beyond 256 children is fully hit (no breadth cap)', () => {
  const root = el('root', null);
  const count = 300;
  const kids = [];
  for (let i = 0; i < count; i += 1) kids.push(el('k' + i, BOX));
  root.childNodes = kids;
  const hits = names(collectHitElementsAtPoint(docOf(root), 10, 10));
  assert.equal(hits.length, count);
  const expected = [];
  for (let i = count - 1; i >= 0; i -= 1) expected.push('k' + i);
  assert.deepEqual(hits, expected);
});

function sharedTree(noneFirst) {
  const root = el('root', null);
  const noneParent = el('noneParent', null, { style: { pointerEvents: 'none' } });
  const autoParent = el('autoParent', null);
  const shared = el('shared', BOX);
  noneParent.childNodes = [shared];
  autoParent.childNodes = [shared];
  root.childNodes = noneFirst ? [noneParent, autoParent] : [autoParent, noneParent];
  return root;
}

test('shared node under none-parent first still hits via auto-parent', () => {
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(sharedTree(true)), 10, 10)), ['shared']);
});

test('shared node under auto-parent first still hits via auto-parent', () => {
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(sharedTree(false)), 10, 10)), ['shared']);
});

test('shared node under hidden-visibility parent first still hits via visible parent', () => {
  const root = el('root', null);
  const hiddenParent = el('hiddenParent', null, { style: { visibility: 'hidden' } });
  const autoParent = el('autoParent', null);
  const shared = el('shared', BOX);
  hiddenParent.childNodes = [shared];
  autoParent.childNodes = [shared];
  root.childNodes = [hiddenParent, autoParent];
  assert.deepEqual(names(collectHitElementsAtPoint(docOf(root), 10, 10)), ['shared']);
});
