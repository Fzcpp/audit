import test from 'node:test';
import assert from 'node:assert/strict';

import { createPointerRouter, POINTER_INPUT_TYPES } from '../../src/event-geometry/pointer-routing.mjs';

// Self-contained mock UINode harness (mirrors pointer-routing.test.mjs conventions).
function makeUINode(tagName = 'DIV', opts = {}) {
  const listeners = new Map();
  const node = {
    tagName,
    nodeType: 1,
    id: opts.id,
    attrs: {},
    style: {},
    parentElement: opts.parentElement || null,
    children: [],
    isConnected: true,
    inert: false,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, removed: false });
    },
    hasAttribute(name) { return name in this.attrs; },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    setAttribute(name, value = '') { this.attrs[name] = String(value); },
    contains(other) {
      let cur = other || null;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (cur === this) return true;
        seen.add(cur);
        try { cur = cur.parentElement || null; } catch { cur = null; }
      }
      return false;
    },
    get _listeners() { return listeners; },
    ...opts.extra,
  };
  return node;
}

function connect(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

// Cycle-safe bounded dispatcher: walks ancestors with a seen-set so cyclic
// parent fixtures exercise the router's own bounds, not the harness's.
function makeBoundedDispatcher() {
  return function dispatchDomEvent(target, evt) {
    const chain = [];
    const seen = new Set();
    let cur = target;
    while (cur && !seen.has(cur) && chain.length < 256) {
      seen.add(cur);
      chain.push(cur);
      try { cur = cur.parentElement || cur.parentNode || null; } catch { cur = null; }
    }
    const order = evt.bubbles === false ? [target] : chain;
    for (const n of order) {
      evt.currentTarget = n;
      for (const rec of (n._listeners?.get(evt.type) || []).slice()) {
        if (!rec.removed) rec.handler.call(n, evt);
        if (evt.immediatePropagationStopped || evt.__immStop) break;
      }
      if (!evt.bubbles || evt.propagationStopped || evt.cancelBubble || evt.immediatePropagationStopped) break;
    }
    evt.currentTarget = null;
    return !evt.defaultPrevented;
  };
}

// Rect hitTest: nodes carry _x/_y/_w/_h; last matching node in list order wins.
function rectHitTestFactory(nodes, calls) {
  return (x, y) => {
    if (calls) calls.push([x, y]);
    let hit = null;
    for (const n of nodes) {
      if (x >= n._x && x < n._x + n._w && y >= n._y && y < n._y + n._h) hit = n;
    }
    return hit ? { shell: hit } : null;
  };
}

function evInfo(e) {
  return {
    type: e.type,
    pointerId: e.pointerId,
    pointerType: e.pointerType,
    clientX: e.clientX,
    clientY: e.clientY,
    target: e.target,
  };
}

test('M1348 coords: basic pointerdown/move/up at coordinates routes to hit node, clientX/clientY preserved (not swapped, not double-offset), pointerId preserved across the sequence', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const root = makeUINode('DIV', { id: 'root' });
  const a = connect(root, makeUINode('DIV', { id: 'A' }));
  a._x = 0; a._y = 0; a._w = 100; a._h = 100;
  const seen = [];
  for (const t of ['pointerdown', 'pointermove', 'pointerup']) {
    a.addEventListener(t, (e) => { if (e.target === a) seen.push(evInfo(e)); });
  }
  const calls = [];
  const router = createPointerRouter({ hitTest: rectHitTestFactory([a], calls), dispatchDomEvent });

  const d = router.handleEvent({ type: 'pointerdown', pointerId: 42, pointerType: 'mouse', clientX: 15, clientY: 25 });
  const m = router.handleEvent({ type: 'pointermove', pointerId: 42, pointerType: 'mouse', clientX: 55, clientY: 66 });
  const u = router.handleEvent({ type: 'pointerup', pointerId: 42, pointerType: 'mouse', clientX: 77, clientY: 88 });

  assert.equal(d.dispatched, true);
  assert.equal(d.target, a, 'event target matches hit node at (15,25)');
  assert.equal(m.target, a);
  assert.equal(u.target, a);
  assert.deepEqual(seen.map((s) => [s.type, s.pointerId, s.clientX, s.clientY]), [
    ['pointerdown', 42, 15, 25],
    ['pointermove', 42, 55, 66],
    ['pointerup', 42, 77, 88],
  ], 'pointerId preserved across down/move/up and clientX/clientY are the routed coordinates verbatim');
  assert.equal(d.event.clientX, 15);
  assert.equal(d.event.clientY, 25);
  assert.equal(m.event.clientX, 55);
  assert.equal(m.event.clientY, 66);
  assert.equal(u.event.clientX, 77);
  assert.equal(u.event.clientY, 88);
  assert.deepEqual(calls.slice(0, 3), [[15, 25], [55, 66], [77, 88]], 'hitTest receives (clientX, clientY) in order');
});

test('M1348 coords: zero, negative, fractional and string coordinates reach the event unmodified; distinct page/screen coordinates are not conflated with client coordinates', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const root = makeUINode('DIV', { id: 'root' });
  const a = connect(root, makeUINode('DIV', { id: 'A' }));
  a._x = -1000; a._y = -1000; a._w = 5000; a._h = 5000;
  const calls = [];
  const router = createPointerRouter({ hitTest: rectHitTestFactory([a], calls), dispatchDomEvent });

  const cases = [
    [{ clientX: 0, clientY: 0 }, 0, 0],
    [{ clientX: -5, clientY: -7 }, -5, -7],
    [{ clientX: 12.5, clientY: 33.75 }, 12.5, 33.75],
    [{ clientX: '30', clientY: '40' }, 30, 40],
  ];
  for (const [coords, expectX, expectY] of cases) {
    const r = router.handleEvent({ type: 'pointerdown', pointerId: 3, pointerType: 'mouse', ...coords });
    router.handleEvent({ type: 'pointerup', pointerId: 3, pointerType: 'mouse', ...coords });
    assert.equal(r.dispatched, true);
    assert.equal(r.event.clientX, expectX);
    assert.equal(r.event.clientY, expectY);
  }
  const fracCalls = calls.filter((c) => c[0] === 12.5);
  assert.ok(fracCalls.length >= 1 && fracCalls.every(([, y]) => y === 33.75), 'fractional coordinates reach hitTest unrounded');

  const distinct = router.handleEvent({
    type: 'pointerdown', pointerId: 4, pointerType: 'mouse',
    clientX: 30, clientY: 40, pageX: 100, pageY: 200, screenX: 300, screenY: 400,
  });
  assert.equal(distinct.event.clientX, 30);
  assert.equal(distinct.event.clientY, 40);
  assert.equal(distinct.event.pageX, 100);
  assert.equal(distinct.event.pageY, 200);
  assert.equal(distinct.event.screenX, 300);
  assert.equal(distinct.event.screenY, 400);
  router.handleEvent({ type: 'pointerup', pointerId: 4, pointerType: 'mouse', clientX: 30, clientY: 40 });

  // elementFromPoint(x, y) passes its arguments to hitTest in (x, y) order.
  calls.length = 0;
  assert.equal(router.elementFromPoint(33, 44), a);
  assert.deepEqual(calls, [[33, 44]]);
});

test('M1348 pointerId: 0 and string/numeric ids stay consistent across pointerdown/move/up; omitted id defaults to 1', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const root = makeUINode('DIV', { id: 'root' });
  const a = connect(root, makeUINode('DIV', { id: 'A' }));
  a._x = 0; a._y = 0; a._w = 100; a._h = 100;
  const seen = [];
  for (const t of ['pointerdown', 'pointermove', 'pointerup']) {
    a.addEventListener(t, (e) => { if (e.target === a) seen.push([e.type, e.pointerId]); });
  }
  const router = createPointerRouter({ hitTest: rectHitTestFactory([a]), dispatchDomEvent });

  router.handleEvent({ type: 'pointerdown', pointerId: 0, pointerType: 'pen', clientX: 10, clientY: 10 });
  router.handleEvent({ type: 'pointermove', pointerId: 0, pointerType: 'pen', clientX: 20, clientY: 20 });
  const up0 = router.handleEvent({ type: 'pointerup', pointerId: 0, pointerType: 'pen', clientX: 20, clientY: 20 });
  assert.deepEqual(seen, [['pointerdown', 0], ['pointermove', 0], ['pointerup', 0]], 'pointerId=0 preserved, not swallowed by a || default');
  assert.equal(up0.dispatched, true);

  seen.length = 0;
  router.handleEvent({ type: 'pointerdown', pointerId: '9', pointerType: 'touch', clientX: 10, clientY: 10 });
  router.handleEvent({ type: 'pointermove', pointerId: 9, pointerType: 'touch', clientX: 20, clientY: 20 });
  const up9 = router.handleEvent({ type: 'pointerup', pointerId: '9', pointerType: 'touch', clientX: 20, clientY: 20 });
  assert.deepEqual(seen, [['pointerdown', 9], ['pointermove', 9], ['pointerup', 9]], 'string "9" and numeric 9 address the same contact');
  assert.equal(up9.dispatched, true);

  seen.length = 0;
  const dOmit = router.handleEvent({ type: 'pointerdown', pointerType: 'mouse', clientX: 10, clientY: 10 });
  const mOmit = router.handleEvent({ type: 'pointermove', pointerType: 'mouse', clientX: 20, clientY: 20 });
  assert.equal(dOmit.event.pointerId, 1);
  assert.equal(mOmit.event.pointerId, 1);
  router.handleEvent({ type: 'pointerup', pointerType: 'mouse', clientX: 20, clientY: 20 });
});

test('M1348 rule: disabled targets are not hit for click (module rule); pointerdown still routes per module eligibility', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const root = makeUINode('DIV', { id: 'root' });
  const dis = connect(root, makeUINode('BUTTON', { id: 'DIS' }));
  dis.disabled = true;
  dis._x = 0; dis._y = 0; dis._w = 50; dis._h = 50;
  const ena = connect(root, makeUINode('BUTTON', { id: 'ENA' }));
  ena._x = 0; ena._y = 0; ena._w = 50; ena._h = 50;
  const seen = [];
  for (const n of [dis, ena]) {
    for (const t of ['pointerdown', 'click']) n.addEventListener(t, (e) => { if (e.target === n) seen.push([e.type, n.id]); });
  }

  // Disabled node is topmost (later in paint order): click falls through to the enabled node below.
  // (Fallthrough needs the hit list to offer both nodes, like a real hitTest path.)
  const router = createPointerRouter({ hitTest: () => [{ shell: ena }, { shell: dis }], dispatchDomEvent });
  const c = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(c.dispatched, true);
  assert.equal(c.target, ena, 'click over disabled top node lands on the enabled node below');
  assert.deepEqual(seen, [['click', 'ENA']]);

  // Pointerdown eligibility does not include disabled (module rule): it routes to the topmost node.
  seen.length = 0;
  const d = router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(d.dispatched, true);
  assert.equal(d.target, dis, 'pointerdown routes to disabled top node per module eligibility (disabled gates click only)');
  assert.deepEqual(seen, [['pointerdown', 'DIS']]);
  router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });

  // Disabled-only candidate list: click dispatches nowhere.
  seen.length = 0;
  const router2 = createPointerRouter({ hitTest: rectHitTestFactory([dis]), dispatchDomEvent });
  const c2 = router2.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(c2.dispatched, false);
  assert.deepEqual(seen, []);
});

test('M1348 rule: display:none / hidden targets are not hit; routing falls through or blocks without throwing', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const variants = [
    ['style.display', (n) => { n.style.display = 'none'; }],
    ['computedStyle.display', (n) => { n.computedStyle = { display: 'none' }; }],
    ['display field', (n) => { n.display = 'none'; }],
    ['hidden attr', (n) => { n.attrs.hidden = ''; }],
    ['hidden prop', (n) => { n.hidden = true; }],
  ];
  for (const [label, setup] of variants) {
    const root = makeUINode('DIV', { id: 'root' });
    const a = connect(root, makeUINode('DIV', { id: 'A' }));
    a._x = 0; a._y = 0; a._w = 50; a._h = 50;
    setup(a);
    const router = createPointerRouter({ hitTest: rectHitTestFactory([a]), dispatchDomEvent });
    const d = router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
    assert.equal(d.dispatched, false, `${label}: display:none/hidden target is not hit`);
  }

  // display:none ancestor hides the subtree; the background below wins.
  const root = makeUINode('DIV', { id: 'root' });
  const wrap = connect(root, makeUINode('DIV', { id: 'wrap' }));
  wrap.style.display = 'none';
  const child = connect(wrap, makeUINode('BUTTON', { id: 'child' }));
  child._x = 0; child._y = 0; child._w = 50; child._h = 50;
  const bg = connect(root, makeUINode('BUTTON', { id: 'bg' }));
  bg._x = 0; bg._y = 0; bg._w = 50; bg._h = 50;
  const router = createPointerRouter({ hitTest: () => [{ shell: bg }, { shell: child }], dispatchDomEvent });
  const r = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(r.dispatched, true);
  assert.equal(r.target, bg, 'display:none ancestor subtree skipped, background below hit');
});

test('M1348 capture target: explicit capture keeps move/up on the capture target outside its rect, coordinates preserved, release on up', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const root = makeUINode('DIV', { id: 'root' });
  const a = connect(root, makeUINode('DIV', { id: 'A' }));
  a._x = 0; a._y = 0; a._w = 50; a._h = 50;
  const b = connect(root, makeUINode('DIV', { id: 'B' }));
  b._x = 100; b._y = 100; b._w = 50; b._h = 50;
  const seen = [];
  for (const n of [a, b]) {
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'gotpointercapture', 'lostpointercapture']) {
      n.addEventListener(t, (e) => {
        if (e.target === n) seen.push([e.type, n.id, e.pointerId, e.clientX, e.clientY]);
        if (e.type === 'pointerdown' && n === a) e.target.setPointerCapture(e.pointerId);
      });
    }
  }
  const router = createPointerRouter({ hitTest: rectHitTestFactory([a, b]), dispatchDomEvent });

  router.handleEvent({ type: 'pointerdown', pointerId: 8, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(router.hasPointerCapture(a, 8), true);
  const m = router.handleEvent({ type: 'pointermove', pointerId: 8, pointerType: 'mouse', clientX: 120, clientY: 130 });
  const u = router.handleEvent({ type: 'pointerup', pointerId: 8, pointerType: 'mouse', clientX: 140, clientY: 150 });

  assert.equal(m.target, a, 'move outside the rect still targets the capture node');
  assert.equal(u.target, a, 'up outside the rect still targets the capture node');
  assert.deepEqual(seen, [
    ['pointerdown', 'A', 8, 10, 10],
    ['gotpointercapture', 'A', 8, 10, 10],
    ['pointermove', 'A', 8, 120, 130],
    ['pointerup', 'A', 8, 140, 150],
    ['lostpointercapture', 'A', 8, 140, 150],
  ], 'capture-target events carry pointerId and coordinates verbatim; got/lost bracket the captured sequence');
  assert.equal(router.hasPointerCapture(a, 8), false, 'capture released after pointerup');
});

test('M1348 capture target: display:none capture target is released and routing falls back to hit routing', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const root = makeUINode('DIV', { id: 'root' });
  const a = connect(root, makeUINode('DIV', { id: 'A' }));
  a._x = 0; a._y = 0; a._w = 50; a._h = 50;
  const b = connect(root, makeUINode('DIV', { id: 'B' }));
  b._x = 100; b._y = 100; b._w = 50; b._h = 50;
  const seen = [];
  a.addEventListener('pointerdown', (e) => e.target.setPointerCapture(e.pointerId));
  for (const n of [a, b]) {
    for (const t of ['pointermove', 'lostpointercapture']) {
      n.addEventListener(t, (e) => { if (e.target === n) seen.push([e.type, n.id, e.clientX, e.clientY]); });
    }
  }
  const router = createPointerRouter({ hitTest: rectHitTestFactory([a, b]), dispatchDomEvent });

  router.handleEvent({ type: 'pointerdown', pointerId: 8, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(router.hasPointerCapture(a, 8), true);
  a.style.display = 'none';
  const m = router.handleEvent({ type: 'pointermove', pointerId: 8, pointerType: 'mouse', clientX: 120, clientY: 130 });

  assert.equal(m.target, b, 'unusable capture target releases; move routes by coordinates to B');
  assert.equal(router.hasPointerCapture(a, 8), false);
  assert.deepEqual(seen, [
    ['lostpointercapture', 'A', 120, 130],
    ['pointermove', 'B', 120, 130],
  ]);
});

test('M1348 missing optional fields: bare/plain shell objects route without throwing (fallback dispatch and elementFromPoint)', () => {
  // { shell: plain } with fallback dispatch (no injected dispatcher): onpointerdown fires.
  const plain = { id: 'plain' };
  const seen = [];
  plain.onpointerdown = (e) => seen.push([e.type, e.pointerId, e.clientX, e.clientY, e.target === plain]);
  const router = createPointerRouter({ hitTest: () => ({ shell: plain }) });
  const r = router.handleEvent({ type: 'pointerdown', pointerId: 4, pointerType: 'mouse', clientX: 1, clientY: 2 });
  assert.equal(r.dispatched, true);
  assert.equal(r.target, plain);
  assert.deepEqual(seen, [['pointerdown', 4, 1, 2, true]]);
  assert.equal(router.elementFromPoint(1, 2), plain);

  // Bare object returned directly by hitTest.
  const bare = { id: 'bare' };
  const bareSeen = [];
  bare.onpointerdown = (e) => bareSeen.push(e.type);
  const router2 = createPointerRouter({ hitTest: () => bare });
  const r2 = router2.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r2.dispatched, true);
  assert.equal(r2.target, bare);
  assert.deepEqual(bareSeen, ['pointerdown']);

  // Frozen plain shell: capture-API installation must not throw.
  const frozen = Object.freeze({ id: 'frozen' });
  const router3 = createPointerRouter({ hitTest: () => ({ shell: frozen }) });
  const r3 = router3.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r3.dispatched, true);
  assert.equal(r3.target, frozen);

  // Null holes in the candidate list are skipped.
  const withNulls = createPointerRouter({ hitTest: () => [null, undefined, { shell: plain }] });
  const r4 = withNulls.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r4.dispatched, true);
  assert.equal(r4.target, plain);

  // { path: [...] } hit shape.
  const viaPath = createPointerRouter({ hitTest: () => ({ path: [{ shell: plain }] }) });
  const r5 = viaPath.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r5.dispatched, true);
  assert.equal(r5.target, plain);
});

test('M1348 missing optional fields: throwing style/visibility/parent getters never abort routing', () => {
  const dispatchDomEvent = makeBoundedDispatcher();

  const evilStyle = { tagName: 'DIV', id: 'evilStyle', get style() { throw new Error('style boom'); } };
  const r1 = createPointerRouter({ hitTest: () => ({ shell: evilStyle }), dispatchDomEvent })
    .handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r1.dispatched, true, 'throwing style getter on the shell does not abort routing');

  const root = makeUINode('DIV', { id: 'root' });
  const mid = connect(root, makeUINode('DIV', { id: 'mid' }));
  Object.defineProperty(mid, 'style', { get() { throw new Error('mid style boom'); } });
  const leaf = connect(mid, makeUINode('DIV', { id: 'leaf' }));
  const seen = [];
  leaf.addEventListener('pointerdown', (e) => { if (e.target === leaf) seen.push(e.type); });
  const r2 = createPointerRouter({ hitTest: () => ({ shell: leaf }), dispatchDomEvent })
    .handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r2.dispatched, true, 'throwing style getter on an ancestor does not abort routing');
  assert.deepEqual(seen, ['pointerdown']);

  for (const field of ['visible', 'pointerEvents', 'visibility', 'hidden', 'disabled', 'isConnected', 'computedStyle']) {
    const evil = makeUINode('DIV', { id: 'evil-' + field });
    Object.defineProperty(evil, field, { get() { throw new Error('boom-' + field); } });
    const router = createPointerRouter({ hitTest: () => ({ shell: evil }), dispatchDomEvent });
    const r = router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
    assert.equal(r.dispatched, true, `throwing ${field} getter does not abort routing`);
  }

  const evilParent = makeUINode('DIV', { id: 'evilParent' });
  Object.defineProperty(evilParent, 'parentElement', { get() { throw new Error('boom-parent'); } });
  const parentSeen = [];
  evilParent.addEventListener('pointerdown', (e) => { if (e.target === evilParent) parentSeen.push(e.type); });
  const r3 = createPointerRouter({ hitTest: () => ({ shell: evilParent }), dispatchDomEvent })
    .handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r3.dispatched, true, 'throwing parentElement getter does not abort routing');
  assert.deepEqual(parentSeen, ['pointerdown']);
});

test('M1348 robustness: cyclic parent chains and self-referential nodes terminate and still route the full sequence', () => {
  const dispatchDomEvent = makeBoundedDispatcher();
  const a = makeUINode('DIV', { id: 'CA' });
  const b = makeUINode('DIV', { id: 'CB' });
  a.parentElement = b;
  b.parentElement = a;
  const seen = [];
  for (const t of ['pointerdown', 'pointermove', 'pointerup']) {
    a.addEventListener(t, (e) => { if (e.target === a) seen.push([e.type, e.pointerId, e.clientX, e.clientY]); });
  }
  const router = createPointerRouter({ hitTest: () => ({ shell: a }), dispatchDomEvent });
  const d = router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 2 });
  const m = router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 3, clientY: 4 });
  const u = router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: 6 });
  assert.equal(d.dispatched, true);
  assert.equal(m.dispatched, true);
  assert.equal(u.dispatched, true);
  assert.deepEqual(seen, [
    ['pointerdown', 1, 1, 2],
    ['pointermove', 1, 3, 4],
    ['pointerup', 1, 5, 6],
  ]);
  assert.equal(router.elementFromPoint(1, 1), a);

  // Self-parent node.
  const selfParent = makeUINode('DIV', { id: 'SP' });
  selfParent.parentElement = selfParent;
  const router2 = createPointerRouter({ hitTest: () => ({ shell: selfParent }), dispatchDomEvent });
  const r2 = router2.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 1, clientY: 1 });
  assert.equal(r2.dispatched, true);
  assert.equal(r2.target, selfParent);
});

test('M1348 exports: POINTER_INPUT_TYPES covers the routed pointer types', () => {
  for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'click']) {
    assert.ok(POINTER_INPUT_TYPES.includes(t), `${t} supported`);
  }
});
