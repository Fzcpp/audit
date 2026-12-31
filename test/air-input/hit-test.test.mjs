import test from 'node:test';
import assert from 'node:assert/strict';

import { hitTestDocument } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  DISPLAY, STYLE_U32, createStyleRecord, writeStyleI32, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  return {
    d,
    layout,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    hit(x, y, extra = {}) {
      return hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        ...extra,
      });
    },
  };
}

test('overlapping siblings: later DOM sibling paints on top, earlier wins outside overlap', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="back"></div><div id="front"></div>';
  const back = s.d.getElementById('back');
  const front = s.d.getElementById('front');
  s.set(back, 0, 0, 100, 100);
  s.set(front, 50, 50, 100, 100);
  const top = s.hit(60, 60);
  assert.equal(top.target, front);
  assert.deepEqual(top.path, [s.d.documentElement, s.d.body, front]);
  assert.equal(s.hit(10, 10).target, back);
});

test('child paints above parent; parent remains target outside child box', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="parent"><span id="child"></span></div>';
  const parent = s.d.getElementById('parent');
  const child = s.d.getElementById('child');
  s.set(parent, 0, 0, 200, 200);
  s.set(child, 20, 20, 50, 50);
  const childHit = s.hit(30, 30);
  assert.equal(childHit.target, child);
  assert.deepEqual(childHit.path, [s.d.documentElement, s.d.body, parent, child]);
  assert.equal(s.hit(150, 150).target, parent);
});

test('higher zIndex wins regardless of DOM order; equal nonzero z breaks ties by DOM order', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="first"></div><div id="second"></div><div id="third"></div>';
  const first = s.d.getElementById('first');
  const second = s.d.getElementById('second');
  const third = s.d.getElementById('third');
  first.style.zIndex = '5';
  second.style.zIndex = '1';
  s.set(first, 0, 0, 100, 100);
  s.set(second, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, first);

  second.style.zIndex = '5';
  s.set(third, 0, 0, 100, 100);
  third.style.zIndex = '5';
  assert.equal(s.hit(10, 10).target, third);
});

test('stacking context: parent z=5 subtree stays above sibling z=4, sibling z=6 wins', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="ctx"><span id="kid"></span></div><div id="sib"></div>';
  const ctx = s.d.getElementById('ctx');
  const kid = s.d.getElementById('kid');
  const sib = s.d.getElementById('sib');
  ctx.style.zIndex = '5';
  sib.style.zIndex = '4';
  s.set(ctx, 0, 0, 200, 200);
  s.set(kid, 20, 20, 40, 40);
  s.set(sib, 0, 0, 200, 200);
  assert.equal(s.hit(30, 30).target, kid);
  sib.style.zIndex = '6';
  assert.equal(s.hit(30, 30).target, sib);
});

test('negative z-index paints below normal flow; child z-index hoists out of non-context parent', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="flow"></div><div id="neg"></div><div id="wrap"><span id="hoist"></span></div><div id="mid"></div>';
  const flow = s.d.getElementById('flow');
  const neg = s.d.getElementById('neg');
  const wrap = s.d.getElementById('wrap');
  const hoist = s.d.getElementById('hoist');
  const mid = s.d.getElementById('mid');
  neg.style.zIndex = '-1';
  hoist.style.zIndex = '10';
  mid.style.zIndex = '5';
  s.set(flow, 0, 0, 100, 100);
  s.set(neg, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, flow);

  s.set(wrap, 300, 0, 100, 100);
  s.set(hoist, 310, 10, 30, 30);
  s.set(mid, 300, 0, 100, 100);
  assert.equal(s.hit(315, 15).target, hoist);
});

test('display none from inline style or StyleRecord prunes the whole subtree', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="under"></div><div id="hidden"><span id="hiddenKid"></span></div>';
  const under = s.d.getElementById('under');
  const hidden = s.d.getElementById('hidden');
  const hiddenKid = s.d.getElementById('hiddenKid');
  hidden.style.display = 'none';
  s.set(under, 0, 0, 100, 100);
  s.set(hidden, 0, 0, 100, 100);
  s.set(hiddenKid, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, under);
  s.layout.delete(under);
  s.layout.set(under, 200, 200, 10, 10);
  assert.equal(s.hit(10, 10), null);

  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.NONE);
  hidden.style.display = '';
  hidden.styleRecord = rec;
  assert.equal(s.hit(10, 10), null);
});

test('pointer-events none passes through to lower sibling, children keep own semantics', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="bottom"></div><div id="overlay"><span id="overlayKid"></span></div>';
  const bottom = s.d.getElementById('bottom');
  const overlay = s.d.getElementById('overlay');
  const overlayKid = s.d.getElementById('overlayKid');
  overlay.style.pointerEvents = 'none';
  s.set(bottom, 0, 0, 100, 100);
  s.set(overlay, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, bottom);

  s.set(overlayKid, 0, 0, 100, 100);
  // CSS inheritance (M986): undeclared child inherits `none` and passes through.
  assert.equal(s.hit(10, 10).target, bottom, 'undeclared child inherits none');
  overlayKid.style.pointerEvents = 'auto';
  assert.equal(s.hit(10, 10).target, overlayKid, 'explicit auto hits through parent none');

  overlayKid.style.pointerEvents = 'none';
  assert.equal(s.hit(10, 10).target, bottom);

  s.layout.delete(bottom);
  overlayKid.style.pointerEvents = '';
  overlay.style.pointerEvents = 'none';
  s.layout.delete(overlayKid);
  assert.equal(s.hit(10, 10), null);
});

test('visibility hidden skips node itself while visible descendants still hit', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="parent"><span id="hiddenKid"></span><span id="visibleKid"></span></div>';
  const parent = s.d.getElementById('parent');
  const hiddenKid = s.d.getElementById('hiddenKid');
  const visibleKid = s.d.getElementById('visibleKid');
  parent.style.visibility = 'hidden';
  hiddenKid.style.visibility = 'hidden';
  visibleKid.style.visibility = 'visible';
  s.set(parent, 0, 0, 200, 200);
  s.set(hiddenKid, 0, 0, 50, 50);
  s.set(visibleKid, 60, 0, 50, 50);
  assert.equal(s.hit(10, 10), null);
  const hit = s.hit(70, 10);
  assert.equal(hit.target, visibleKid);
  assert.deepEqual(hit.path, [s.d.documentElement, s.d.body, parent, visibleKid]);
});

test('clipRect excludes node and subtree; nested clips intersect', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="outer"><div id="inner"><span id="leaf"></span></div></div>';
  const outer = s.d.getElementById('outer');
  const inner = s.d.getElementById('inner');
  const leaf = s.d.getElementById('leaf');
  s.set(outer, 0, 0, 300, 300, { clipRect: [0, 0, 100, 100] });
  s.set(inner, 0, 0, 300, 300, { clipRect: { x: 50, y: 50, width: 100, height: 100 } });
  s.set(leaf, 0, 0, 300, 300);
  assert.equal(s.hit(25, 25).target, outer);
  assert.equal(s.hit(120, 120), null);
  assert.equal(s.hit(50, 50).target, leaf);
  assert.equal(s.hit(99.5, 99.5).target, leaf);
  assert.equal(s.hit(100, 100), null);
  assert.equal(s.hit(10, 10).target, outer);
});

test('text node hit maps to parent element even when only the text box covers the point', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="label"><span id="txt">hello</span></div>';
  const label = s.d.getElementById('label');
  const span = s.d.getElementById('txt');
  const text = span.firstChild;
  s.set(label, 0, 0, 200, 100);
  s.set(span, 0, 0, 1, 1);
  s.set(text, 10, 10, 60, 20);
  const hit = s.hit(20, 20);
  assert.equal(hit.target, span);
  assert.deepEqual(hit.path, [s.d.documentElement, s.d.body, label, span]);
  assert.equal(text.nodeType, 3);
  assert.equal(s.hit(150, 50).target, label);
});

test('text hit follows its direct parent style for pointer-events none and visibility hidden', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="p1"><span id="s1">a</span></div><div id="p2"><span id="s2">b</span></div>';
  const p1 = s.d.getElementById('p1');
  const s1 = s.d.getElementById('s1');
  const s2 = s.d.getElementById('s2');
  p1.style.pointerEvents = 'none';
  s.set(p1, 100, 100, 100, 100);
  s.set(s1.firstChild, 10, 10, 50, 20);
  // CSS inheritance (M986): undeclared span inherits p1 `none` -> text passes through.
  assert.equal(s.hit(20, 20), null, 'undeclared span inherits pe none');
  s1.style.pointerEvents = 'auto';
  assert.equal(s.hit(20, 20)?.target, s1, 'explicit auto span re-enables its text');
  s1.style.pointerEvents = 'none';
  assert.equal(s.hit(20, 20), null);
  s1.style.pointerEvents = '';
  assert.equal(s.hit(20, 20, { styleOf: (n) => (n === s1.firstChild ? { pointerEvents: 'none' } : null) }), null);
  assert.equal(s.hit(20, 20, { styleOf: (n) => (n === s1.firstChild ? { visibility: 'hidden' } : null) }), null);

  s2.parentNode.style.visibility = 'hidden';
  s.set(s2.parentNode, 200, 0, 100, 100);
  s.set(s2.firstChild, 210, 10, 50, 20);
  // CSS inheritance (M986): undeclared span inherits hidden -> null;
  // explicit `visible` overrides the hidden ancestor (CSS visibility rule).
  assert.equal(s.hit(220, 20), null, 'undeclared span inherits visibility hidden');
  s2.style.visibility = 'visible';
  assert.equal(s.hit(220, 20)?.target, s2, 'explicit visible span hits through hidden parent');
  s2.style.visibility = 'hidden';
  assert.equal(s.hit(220, 20), null);
});

test('nodes without layout never hit; invalid inputs return null', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="nolayout"></div><div id="laid"></div>';
  const laid = s.d.getElementById('laid');
  s.set(laid, 0, 0, 10, 10);
  assert.equal(s.hit(5, 5).target, laid);
  assert.equal(s.hit(10, 5), null);
  assert.equal(s.hit(5, 10), null);
  assert.equal(s.hit(NaN, 5), null);
  assert.equal(s.hit(5, Infinity), null);
  assert.equal(hitTestDocument(null), null);
  assert.equal(hitTestDocument({ doc: null, x: 0, y: 0 }), null);
  const empty = createVirtualDocument();
  assert.equal(hitTestDocument({ doc: empty, x: 0, y: 0 }), null);
});

test('default layout resolution uses node._layoutRect via doc._layoutProvider', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  const rects = new Map([
    [a, { x: 0, y: 0, width: 50, height: 50 }],
    [b, { x: 40, y: 0, width: 50, height: 50 }],
  ]);
  d._layoutProvider = { getRect: (n) => rects.get(n) || null };
  assert.equal(hitTestDocument({ doc: d, x: 45, y: 10 }).target, b);
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, a);

  d._layoutProvider = (n) => rects.get(n) || null;
  assert.equal(hitTestDocument({ doc: d, x: 45, y: 10 }).target, b);

  d._layoutProvider = { query: (n) => rects.get(n) || null };
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, a);

  d._layoutProvider = { getBoundingClientRect: (n) => rects.get(n) || null };
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, a);

  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10, getLayoutOf: () => null }), null);
});

test('air-layout {x,y,w,h,clipRect} boxes are supported via getLayoutOf', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="a"></div>';
  const a = s.d.getElementById('a');
  s.layout.set(a, { x: 5, y: 5, w: 50, h: 50, clipRect: [0, 0, 30, 30] });
  assert.equal(s.hit(10, 10).target, a);
  assert.equal(s.hit(40, 40), null);
});

test('throwing layout/style hooks are isolated and do not break hit testing', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="bad"></div><div id="good"></div>';
  const bad = s.d.getElementById('bad');
  const good = s.d.getElementById('good');
  s.set(bad, 0, 0, 100, 100);
  s.set(good, 0, 0, 100, 100);
  const res = s.hit(10, 10, {
    getLayoutOf: (n) => {
      if (n === bad) throw new Error('layout boom');
      return s.layout.get(n) || null;
    },
    styleOf: (n) => {
      if (n === good) throw new Error('style boom');
      return null;
    },
  });
  assert.equal(res.target, good);
});

test('StyleRecord zIndex creates stacking context rank', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="low"></div><div id="high"></div>';
  const low = s.d.getElementById('low');
  const high = s.d.getElementById('high');
  const rec = createStyleRecord();
  writeStyleI32(rec, STYLE_U32.Z_INDEX, 12);
  low.styleRecord = rec;
  s.set(low, 0, 0, 100, 100);
  s.set(high, 0, 0, 100, 100);
  assert.equal(s.hit(10, 10).target, low);
});
