import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { attachHitCore, v2HitCore } from './hit-core-fixture.mjs';
import {
  OVERFLOW, STYLE_U32, createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

function makeDoc(provider) {
  const d = createVirtualDocument();
  if (provider !== undefined) d._layoutProvider = provider;
  // M233: document hit queries run in-core (air_hit_*, CAP_HIT_TEST).
  return attachHitCore(d);
}
function boxProvider(map) {
  return (node) => map.get(node) ?? null;
}
function elById(d, id) {
  return d.getElementById(id);
}

test('overlapping siblings: DOM order picks top, elementsFromPoint lists top-to-bottom', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="back"></div><div id="front"></div>';
  const back = elById(d, 'back');
  const front = elById(d, 'front');
  map.set(back, { x: 0, y: 0, width: 100, height: 100 });
  map.set(front, { x: 50, y: 50, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(60, 60), front);
  assert.equal(d.elementFromPoint(10, 10), back);
  assert.deepEqual(d.elementsFromPoint(60, 60), [front, back]);
  assert.deepEqual(d.elementsFromPoint(10, 10), [back]);
  assert.equal(d.elementFromPoint(500, 500), null);
  assert.deepEqual(d.elementsFromPoint(500, 500), []);
});

test('child paints above parent; parent remains hit outside child box; parents appear in list below child', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="parent"><span id="child"></span></div>';
  const parent = elById(d, 'parent');
  const child = elById(d, 'child');
  map.set(parent, { x: 0, y: 0, width: 200, height: 200 });
  map.set(child, { x: 20, y: 20, width: 50, height: 50 });
  assert.equal(d.elementFromPoint(30, 30), child);
  assert.equal(d.elementFromPoint(150, 150), parent);
  const list = d.elementsFromPoint(30, 30);
  assert.equal(list[0], child);
  assert.ok(list.indexOf(parent) > list.indexOf(child), 'parent is below child in the stack');
  assert.deepEqual(list, [child, parent]);
});

test('z-index order, stacking context isolation, negative z-index and flex-item static z-index', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="first"></div><div id="second"></div><div id="third"></div>';
  const first = elById(d, 'first');
  const second = elById(d, 'second');
  const third = elById(d, 'third');
  first.style.zIndex = '5';
  second.style.zIndex = '1';
  for (const n of [first, second, third]) map.set(n, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(10, 10), first, 'higher z-index wins over later DOM order');
  assert.deepEqual(d.elementsFromPoint(10, 10), [first, second, third]);

  second.style.zIndex = '5';
  third.style.zIndex = '5';
  assert.equal(d.elementFromPoint(10, 10), third, 'equal z-index ties break by DOM order');

  // stacking context: ctx (z=5) subtree stays above sibling z=4; sibling z=6 wins.
  const map2 = new Map();
  const d2 = makeDoc(boxProvider(map2));
  d2.body.innerHTML = '<div id="ctx"><span id="kid"></span></div><div id="sib"></div>';
  const ctx = elById(d2, 'ctx');
  const kid = elById(d2, 'kid');
  const sib = elById(d2, 'sib');
  ctx.style.zIndex = '5';
  sib.style.zIndex = '4';
  map2.set(ctx, { x: 0, y: 0, width: 200, height: 200 });
  map2.set(kid, { x: 20, y: 20, width: 40, height: 40 });
  map2.set(sib, { x: 0, y: 0, width: 200, height: 200 });
  assert.equal(d2.elementFromPoint(30, 30), kid);
  assert.deepEqual(d2.elementsFromPoint(30, 30), [kid, ctx, sib]);
  sib.style.zIndex = '6';
  assert.equal(d2.elementFromPoint(30, 30), sib);

  // negative z-index paints below normal flow.
  const map3 = new Map();
  const d3 = makeDoc(boxProvider(map3));
  d3.body.innerHTML = '<div id="flow"></div><div id="neg"></div>';
  const flow = elById(d3, 'flow');
  const neg = elById(d3, 'neg');
  neg.style.zIndex = '-1';
  map3.set(flow, { x: 0, y: 0, width: 100, height: 100 });
  map3.set(neg, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d3.elementFromPoint(10, 10), flow);
  assert.deepEqual(d3.elementsFromPoint(10, 10), [flow, neg]);

  // explicit static z-index is ignored for non-flex items; flex containers make it apply.
  const map4 = new Map();
  const d4 = makeDoc(boxProvider(map4));
  d4.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = elById(d4, 'a');
  const b = elById(d4, 'b');
  a.style.position = 'static';
  a.style.zIndex = '99';
  map4.set(a, { x: 0, y: 0, width: 100, height: 100 });
  map4.set(b, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d4.elementFromPoint(10, 10), b, 'static z-index ignored: later sibling wins');
  d4.body.style.display = 'flex';
  assert.equal(d4.elementFromPoint(10, 10), a, 'flex item static z-index applies');
});

test('pointer-events none is skipped with CSS inheritance; explicit auto child re-enables', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="bottom"></div><div id="overlay"><span id="kid"></span></div>';
  const bottom = elById(d, 'bottom');
  const overlay = elById(d, 'overlay');
  const kid = elById(d, 'kid');
  overlay.style.pointerEvents = 'none';
  map.set(bottom, { x: 0, y: 0, width: 100, height: 100 });
  map.set(overlay, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(10, 10), bottom);
  assert.deepEqual(d.elementsFromPoint(10, 10), [bottom], 'pointer-events none overlay excluded entirely');

  map.set(kid, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(10, 10), bottom, 'undeclared child inherits pointer-events:none (CSS inheritance)');
  assert.deepEqual(d.elementsFromPoint(10, 10), [bottom]);

  kid.style.pointerEvents = 'auto';
  assert.equal(d.elementFromPoint(10, 10), kid, 'explicit auto re-enables the child');
  assert.deepEqual(d.elementsFromPoint(10, 10), [kid, bottom]);

  kid.style.pointerEvents = 'none';
  assert.equal(d.elementFromPoint(10, 10), bottom);
});

test('visibility hidden skipped with CSS inheritance; visible child still hits; collapse skipped', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="parent"><span id="hiddenKid"></span><span id="visibleKid"></span></div>';
  const parent = elById(d, 'parent');
  const hiddenKid = elById(d, 'hiddenKid');
  const visibleKid = elById(d, 'visibleKid');
  parent.style.visibility = 'hidden';
  hiddenKid.style.visibility = 'hidden';
  visibleKid.style.visibility = 'visible';
  map.set(parent, { x: 0, y: 0, width: 200, height: 200 });
  map.set(hiddenKid, { x: 0, y: 0, width: 50, height: 50 });
  map.set(visibleKid, { x: 60, y: 0, width: 50, height: 50 });
  assert.equal(d.elementFromPoint(10, 10), null);
  assert.deepEqual(d.elementsFromPoint(10, 10), []);
  assert.equal(d.elementFromPoint(70, 10), visibleKid);
  assert.deepEqual(d.elementsFromPoint(70, 10), [visibleKid]);

  visibleKid.style.visibility = 'collapse';
  assert.equal(d.elementFromPoint(70, 10), null);
});

test('display none prunes the subtree; [hidden] without display prunes; input[type=hidden] never hits', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="under"></div><div id="gone"><span id="goneKid"></span></div>';
  const under = elById(d, 'under');
  const gone = elById(d, 'gone');
  const goneKid = elById(d, 'goneKid');
  gone.style.display = 'none';
  map.set(under, { x: 0, y: 0, width: 100, height: 100 });
  map.set(gone, { x: 0, y: 0, width: 100, height: 100 });
  map.set(goneKid, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(10, 10), under);
  assert.deepEqual(d.elementsFromPoint(10, 10), [under]);

  gone.style.display = '';
  gone.setAttribute('hidden', '');
  assert.equal(d.elementFromPoint(10, 10), under, '[hidden] attribute prunes when no explicit display');

  const map2 = new Map();
  const d2 = makeDoc(boxProvider(map2));
  d2.body.innerHTML = '<input id="hid" type="hidden"><div id="plain"></div>';
  const hid = elById(d2, 'hid');
  const plain = elById(d2, 'plain');
  map2.set(hid, { x: 0, y: 0, width: 100, height: 100 });
  map2.set(plain, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d2.elementFromPoint(10, 10), plain);
});

test('ancestor overflow hidden clips descendants; visible overflow does not clip; fixed descendant escapes', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="clipper"><div id="kid"></div></div>';
  const clipper = elById(d, 'clipper');
  const kid = elById(d, 'kid');
  map.set(clipper, { x: 0, y: 0, width: 50, height: 50 });
  map.set(kid, { x: 0, y: 0, width: 200, height: 200 });
  assert.equal(d.elementFromPoint(25, 25), kid, 'visible overflow (default) does not clip');

  clipper.style.overflow = 'hidden';
  assert.equal(d.elementFromPoint(25, 25), kid);
  assert.equal(d.elementFromPoint(100, 100), null, 'outside the clipping ancestor is not hit');
  assert.deepEqual(d.elementsFromPoint(100, 100), []);

  kid.style.position = 'fixed';
  assert.equal(d.elementFromPoint(100, 100), kid, 'fixed descendant escapes ancestor clip without transformed ancestor');
  kid.style.position = '';
  assert.equal(d.elementFromPoint(100, 100), null);
});

test('provider clipRect intersects down the tree', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="outer"><div id="inner"><span id="leaf"></span></div></div>';
  const outer = elById(d, 'outer');
  const inner = elById(d, 'inner');
  const leaf = elById(d, 'leaf');
  map.set(outer, { x: 0, y: 0, width: 300, height: 300, clipRect: [0, 0, 100, 100] });
  map.set(inner, { x: 0, y: 0, width: 300, height: 300, clipRect: { x: 50, y: 50, width: 100, height: 100 } });
  map.set(leaf, { x: 0, y: 0, width: 300, height: 300 });
  assert.equal(d.elementFromPoint(25, 25), outer);
  assert.equal(d.elementFromPoint(120, 120), null);
  assert.equal(d.elementFromPoint(75, 75), leaf);
  assert.equal(d.elementFromPoint(50, 50), leaf);
  assert.equal(d.elementFromPoint(100, 100), null, 'half-open clip edge excluded');
});

test('getBoundingClientRect coordinate space consistency (clientX/clientY space)', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="box"></div>';
  const box = elById(d, 'box');
  map.set(box, { x: 80, y: 40, width: 120, height: 60 });
  const rect = box.getBoundingClientRect();
  assert.deepEqual(
    { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    { left: 80, top: 40, right: 200, bottom: 100 },
  );
  assert.equal(d.elementFromPoint(rect.left, rect.top), box);
  assert.equal(d.elementFromPoint(rect.right - 0.001, rect.bottom - 0.001), box);
  assert.equal(d.elementFromPoint(rect.right, rect.top), null, 'right edge is half-open');
  assert.equal(d.elementFromPoint(rect.left - 0.001, rect.top), null);
});

test('string numeric coercion, hostile inputs and non-finite coordinates never throw', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="box"></div>';
  const box = elById(d, 'box');
  map.set(box, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint('10', '10'), box, "'10' converts to 10");
  assert.equal(d.elementFromPoint('10.5', 10), box);
  assert.equal(d.elementFromPoint(true, false), box, 'Number(true)=1, Number(false)=0');
  assert.equal(d.elementFromPoint(null, null), box, 'Number(null)=0');
  for (const bad of [NaN, Infinity, -Infinity, undefined, 'abc', 'ten', {}, Symbol('x')]) {
    assert.equal(d.elementFromPoint(bad, 10), null, `x=${String(bad)} -> null`);
    assert.deepEqual(d.elementsFromPoint(bad, 10), []);
    assert.equal(d.elementFromPoint(10, bad), null, `y=${String(bad)} -> null`);
    assert.deepEqual(d.elementsFromPoint(10, bad), []);
  }
  assert.equal(d.elementFromPoint([], 10), box, 'Number([])===0 converts per WebIDL double');
  assert.equal(d.elementFromPoint(10n, 10), box, 'Number(10n)===10 converts per WebIDL double');
  assert.doesNotThrow(() => d.elementFromPoint({ valueOf() { throw new Error('boom'); } }, 10));
  assert.equal(d.elementFromPoint({ valueOf() { throw new Error('boom'); } }, 10), null);
  assert.doesNotThrow(() => d.elementsFromPoint({ [Symbol.toPrimitive]() { throw new Error('boom'); } }, 10));
  assert.deepEqual(d.elementsFromPoint({ [Symbol.toPrimitive]() { throw new Error('boom'); } }, 10), []);
  assert.equal(d.elementFromPoint(), null);
  assert.deepEqual(d.elementsFromPoint(), []);
});

test('negative, out-of-viewport and detached / no-layout documents return null/[]', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="box"></div>';
  const box = elById(d, 'box');
  map.set(box, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(-1, 10), null);
  assert.equal(d.elementFromPoint(10, -1), null);
  assert.deepEqual(d.elementsFromPoint(-1, -1), []);

  // viewport bound via _viewport: points at/beyond the edge are outside.
  d._viewport = { width: 800, height: 600 };
  map.set(box, { x: 700, y: 500, width: 200, height: 200 });
  assert.equal(d.elementFromPoint(750, 550), box);
  assert.equal(d.elementFromPoint(850, 550), null, 'beyond viewport width');
  assert.equal(d.elementFromPoint(750, 650), null, 'beyond viewport height');
  assert.equal(d.elementFromPoint(800, 550), null, 'half-open viewport edge');
  assert.deepEqual(d.elementsFromPoint(850, 550), []);
  delete d._viewport;
  assert.equal(d.elementFromPoint(850, 550), box, 'no viewport bound after removal');

  // no layout provider at all: zero boxes never hit.
  const d2 = createVirtualDocument();
  d2.body.innerHTML = '<div id="a"></div>';
  assert.equal(d2.elementFromPoint(10, 10), null);
  assert.deepEqual(d2.elementsFromPoint(10, 10), []);

  // detached documentElement: returns null/[] and never throws.
  const d3 = makeDoc(boxProvider(new Map()));
  d3.documentElement.parentNode.removeChild(d3.documentElement);
  assert.equal(d3.elementFromPoint(10, 10), null);
  assert.deepEqual(d3.elementsFromPoint(10, 10), []);
});

test('throwing layout provider and hostile style getters are isolated per-node', () => {
  const map = new Map();
  const d = makeDoc((node) => {
    if (node && node._tagLower === 'div' && node.getAttribute('id') === 'bad') throw new Error('layout boom');
    return map.get(node) ?? null;
  });
  d.body.innerHTML = '<div id="bad"></div><div id="good"></div>';
  const bad = elById(d, 'bad');
  const good = elById(d, 'good');
  map.set(bad, { x: 0, y: 0, width: 100, height: 100 });
  map.set(good, { x: 0, y: 0, width: 100, height: 100 });
  assert.doesNotThrow(() => d.elementFromPoint(10, 10));
  assert.equal(d.elementFromPoint(10, 10), good, 'throwing provider isolates only that node');

  const d2 = makeDoc(boxProvider(map));
  d2.body.innerHTML = '<div id="x"></div>';
  const x = elById(d2, 'x');
  map.set(x, { x: 0, y: 0, width: 100, height: 100 });
  Object.defineProperty(x, 'style', {
    configurable: true,
    get() { throw new Error('style boom'); },
  });
  assert.doesNotThrow(() => d2.elementFromPoint(10, 10));
  assert.equal(d2.elementFromPoint(10, 10), x);
});

test('transform: translate/scale hit the transformed quad precisely, not its AABB', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="t"></div><div id="r"></div>';
  const t = elById(d, 't');
  const r = elById(d, 'r');
  map.set(t, { x: 0, y: 0, width: 100, height: 100 });
  map.set(r, { x: 200, y: 0, width: 100, height: 100 });
  t.style.transform = 'translate(50px, 20px)';
  assert.equal(d.elementFromPoint(60, 30), t, 'inside translated quad');
  assert.equal(d.elementFromPoint(10, 10), null, 'pre-transform position no longer hits');
  assert.equal(d.elementFromPoint(140, 110), t, 'near translated far corner');

  r.style.transform = 'rotate(45deg)';
  // Center of rotated box still hits; a corner of the unrotated box misses.
  assert.equal(d.elementFromPoint(250, 50), r);
  assert.equal(d.elementFromPoint(205, 5), null, 'rotated quad excludes the unrotated corner');

  // scale(0) is singular: never hits.
  const map2 = new Map();
  const d2 = makeDoc(boxProvider(map2));
  d2.body.innerHTML = '<div id="z"></div>';
  const z = elById(d2, 'z');
  z.style.transform = 'scale(0)';
  map2.set(z, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d2.elementFromPoint(50, 50), null);

  // 2x scale about center: box grows beyond layout box; outside part still hits.
  const map3 = new Map();
  const d3 = makeDoc(boxProvider(map3));
  d3.body.innerHTML = '<div id="s"></div>';
  const s = elById(d3, 's');
  s.style.transform = 'scale(2)';
  map3.set(s, { x: 100, y: 100, width: 100, height: 100 });
  assert.equal(d3.elementFromPoint(60, 60), s, 'scaled-out region hits');
  assert.equal(d3.elementFromPoint(150, 150), s);
  assert.equal(d3.elementFromPoint(40, 40), null);
});

test('nested positioned ancestors and stacking-context release via opacity', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="outer"><div id="inner"><span id="leaf"></span></div></div><div id="sib"></div>';
  const outer = elById(d, 'outer');
  const inner = elById(d, 'inner');
  const leaf = elById(d, 'leaf');
  const sib = elById(d, 'sib');
  outer.style.position = 'relative';
  inner.style.position = 'absolute';
  leaf.style.position = 'relative';
  sib.style.position = 'relative';
  inner.style.zIndex = '3';
  sib.style.zIndex = '2';
  map.set(outer, { x: 0, y: 0, width: 200, height: 200 });
  map.set(inner, { x: 10, y: 10, width: 100, height: 100 });
  map.set(leaf, { x: 20, y: 20, width: 30, height: 30 });
  map.set(sib, { x: 0, y: 0, width: 200, height: 200 });
  assert.equal(d.elementFromPoint(30, 30), leaf);
  sib.style.zIndex = '4';
  assert.equal(d.elementFromPoint(30, 30), sib, 'higher positioned sibling wins');

  // opacity < 1 forms a stacking context without z-index: child z-index stays trapped.
  const map2 = new Map();
  const d2 = makeDoc(boxProvider(map2));
  d2.body.innerHTML = '<div id="trap"><span id="hoist"></span></div><div id="mid"></div>';
  const trap = elById(d2, 'trap');
  const hoist = elById(d2, 'hoist');
  const mid = elById(d2, 'mid');
  trap.style.opacity = '0.5';
  hoist.style.zIndex = '10';
  mid.style.zIndex = '5';
  map2.set(trap, { x: 0, y: 0, width: 100, height: 100 });
  map2.set(hoist, { x: 10, y: 10, width: 30, height: 30 });
  map2.set(mid, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d2.elementFromPoint(20, 20), mid, 'opacity context traps child z-index');
});

test('text node hit maps to its parent element (never returns the text node)', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="label"><span id="txt">hello</span></div>';
  const label = elById(d, 'label');
  const span = elById(d, 'txt');
  const text = span.firstChild;
  assert.equal(text.nodeType, 3);
  map.set(label, { x: 0, y: 0, width: 200, height: 100 });
  map.set(span, { x: 0, y: 0, width: 1, height: 1 });
  map.set(text, { x: 10, y: 10, width: 60, height: 20 });
  assert.equal(d.elementFromPoint(20, 20), span);
  const list = d.elementsFromPoint(20, 20);
  assert.ok(list.every((n) => n.nodeType === 1), 'elementsFromPoint returns elements only');
  assert.ok(!list.includes(text));
});

test('provider function/object/table forms all feed hit testing (boot attachment shape)', () => {
  const d = makeDoc();
  d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = elById(d, 'a');
  const b = elById(d, 'b');
  const rects = new Map([
    [a, { x: 0, y: 0, width: 50, height: 50 }],
    [b, { x: 40, y: 0, width: 50, height: 50 }],
  ]);
  d._layoutProvider = { getRect: (n) => rects.get(n) || null };
  assert.equal(d.elementFromPoint(45, 10), b);
  d._layoutProvider = (n) => rects.get(n) || null;
  assert.equal(d.elementFromPoint(45, 10), b);
  d._layoutProvider = { query: (n) => rects.get(n) || null };
  assert.equal(d.elementFromPoint(10, 10), a);
  d._layoutProvider = { getBoundingClientRect: (n) => rects.get(n) || null };
  assert.equal(d.elementFromPoint(10, 10), a);
  d._layoutProvider = { boxes: new Map(rects) };
  assert.equal(d.elementFromPoint(10, 10), a);
  d._layoutProvider = { boxes: { [a.nodeId]: { x: 0, y: 0, width: 50, height: 50 } } };
  assert.equal(d.elementFromPoint(10, 10), a);
  // air-layout style {x,y,w,h} shape.
  d._layoutProvider = (n) => (n === a ? { x: 5, y: 5, w: 50, h: 50 } : null);
  assert.equal(d.elementFromPoint(10, 10), a);
});

test('StyleRecord styles participate (display none / overflow clip / pointer-events)', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="under"></div><div id="over"></div>';
  const under = elById(d, 'under');
  const over = elById(d, 'over');
  map.set(under, { x: 0, y: 0, width: 100, height: 100 });
  map.set(over, { x: 0, y: 0, width: 100, height: 100 });
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.DISPLAY, 0); // DISPLAY.NONE
  over.styleRecord = rec;
  assert.equal(d.elementFromPoint(10, 10), under);

  // overflow clip via record on ancestor.
  const map2 = new Map();
  const d2 = makeDoc(boxProvider(map2));
  d2.body.innerHTML = '<div id="clip"><div id="kid"></div></div>';
  const clip = elById(d2, 'clip');
  const kid = elById(d2, 'kid');
  const rec2 = createStyleRecord();
  writeStyleU32(rec2, STYLE_U32.OVERFLOW_X, OVERFLOW.HIDDEN);
  writeStyleU32(rec2, STYLE_U32.OVERFLOW_Y, OVERFLOW.HIDDEN);
  clip.styleRecord = rec2;
  map2.set(clip, { x: 0, y: 0, width: 50, height: 50 });
  map2.set(kid, { x: 0, y: 0, width: 200, height: 200 });
  assert.equal(d2.elementFromPoint(25, 25), kid);
  assert.equal(d2.elementFromPoint(100, 100), null);
});

test('detached subtrees and template content never hit; pointer-events children inside display contents hit', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="real"></div>';
  const real = elById(d, 'real');
  map.set(real, { x: 0, y: 0, width: 100, height: 100 });
  const stray = d.createElement('div');
  map.set(stray, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(d.elementFromPoint(10, 10), real, 'detached node is not in the document tree');
  assert.ok(!d.elementsFromPoint(10, 10).includes(stray));

  d.body.innerHTML = '<div id="wrap"><span id="inner"></span></div><template id="tpl"><span id="inert"></span></template>';
  const wrap = elById(d, 'wrap');
  const inner = elById(d, 'inner');
  const inert = d.querySelector('#tpl span');
  map.set(wrap, { x: 0, y: 0, width: 100, height: 100 });
  map.set(inner, { x: 0, y: 0, width: 100, height: 100 });
  if (inert) map.set(inert, { x: 0, y: 0, width: 100, height: 100 });
  wrap.style.display = 'contents';
  assert.equal(d.elementFromPoint(10, 10), inner, 'display:contents parent skipped, child still hits');
  assert.ok(!d.elementsFromPoint(10, 10).includes(wrap));
});

test('elementsFromPoint returns a fresh plain array each call', () => {
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<div id="box"></div>';
  const box = elById(d, 'box');
  map.set(box, { x: 0, y: 0, width: 100, height: 100 });
  const first = d.elementsFromPoint(10, 10);
  const second = d.elementsFromPoint(10, 10);
  assert.deepEqual(first, [box]);
  assert.notEqual(first, second);
  assert.equal(Array.isArray(first), true);
});

test('clash-royale drag-drop gate shape: elementFromPoint + closest on overlapping hand UI', () => {
  // Mirrors games/clash-royale/src/main.ts:571 usage: the point under the
  // pointer must resolve to the topmost hand-UI element so `closest(...)`
  // can veto the drop. A canvas-under element must not shadow it.
  const map = new Map();
  const d = makeDoc(boxProvider(map));
  d.body.innerHTML = '<canvas id="game"></canvas><div class="battle-bottom" id="hand"><div class="card" id="card"></div></div>';
  const canvas = elById(d, 'game');
  const hand = elById(d, 'hand');
  const card = elById(d, 'card');
  map.set(canvas, { x: 0, y: 0, width: 800, height: 600 });
  map.set(hand, { x: 100, y: 500, width: 400, height: 100 });
  map.set(card, { x: 120, y: 510, width: 80, height: 80 });
  const under = d.elementFromPoint(150, 550);
  assert.equal(under, card);
  assert.ok(under.closest('.battle-bottom'), 'drop veto gate sees hand UI');
  const field = d.elementFromPoint(400, 200);
  assert.equal(field, canvas);
  assert.equal(field.closest('.battle-bottom, .battle-top, .pause-float, .battle-notice, .countdown'), null);
});


test('M233 fail-closed: elementFromPoint/elementsFromPoint return null/[] without a core; provider resolves lazily', () => {
  const map = new Map();
  const d = createVirtualDocument();
  d._layoutProvider = (node) => map.get(node) ?? null;
  d.body.innerHTML = '<div id="a"></div>';
  const a = d.getElementById('a');
  map.set(a, { x: 0, y: 0, width: 50, height: 50 });
  assert.equal(d.elementFromPoint(10, 10), null, 'no core -> null');
  assert.deepEqual(d.elementsFromPoint(10, 10), [], 'no core -> []');
  let core = null;
  d.setHitCoreProvider(() => core);
  assert.equal(d.elementFromPoint(10, 10), null, 'provider returning null -> null');
  assert.deepEqual(d.elementsFromPoint(10, 10), []);
  core = v2HitCore();
  assert.equal(d.elementFromPoint(10, 10), a, 'provider core -> hit');
  d.setHitCoreProvider(null);
  assert.equal(d.elementFromPoint(10, 10), null, 'cleared provider -> fail closed');
  d.setHitCoreProvider(v2HitCore());
  assert.deepEqual(d.elementsFromPoint(10, 10), [a], 'direct core handle form');
  assert.equal(d.elementFromPoint(500, 500), null, 'out-of-viewport stays null with a core');
});
