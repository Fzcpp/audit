import test from 'node:test';
import assert from 'node:assert/strict';

import { createPointerRouter } from '../../src/event-geometry/pointer-routing.mjs';

function makeNode(id) {
  const listeners = new Map();
  return {
    tagName: 'DIV',
    nodeType: 1,
    id,
    style: {},
    attrs: {},
    parentElement: null,
    isConnected: true,
    get _listeners() { return listeners; },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, removed: false });
    },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    getAttribute(name) { return this.hasAttribute(name) ? this.attrs[name] : null; },
    contains(other) {
      let cur = other || null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement || null;
      }
      return false;
    },
  };
}

function connect(parent, child) {
  child.parentElement = parent;
  return child;
}

function makeDomDispatcher() {
  return function dispatchDomEvent(target, evt) {
    const chain = [];
    let cur = target;
    while (cur) { chain.push(cur); cur = cur.parentElement || null; }
    const order = evt.bubbles === false ? [target] : chain;
    for (const node of order) {
      evt.currentTarget = node;
      for (const rec of (node._listeners.get(evt.type) || []).slice()) {
        if (!rec.removed) rec.handler.call(node, evt);
        if (evt.immediatePropagationStopped) break;
      }
      if (!evt.bubbles || evt.propagationStopped || evt.cancelBubble || evt.immediatePropagationStopped) break;
    }
    evt.currentTarget = null;
    return !evt.defaultPrevented;
  };
}

function setup(extraDeps = {}) {
  const root = makeNode('root');
  const a = connect(root, makeNode('A'));
  const a1 = connect(a, makeNode('A1'));
  const b = connect(root, makeNode('B'));
  const b1 = connect(b, makeNode('B1'));
  const points = new Map([
    ['10,10', a],
    ['11,11', a1],
    ['20,20', b],
    ['21,21', b1],
  ]);
  const router = createPointerRouter({
    hitTest: (x, y) => points.get(`${x},${y}`) || null,
    dispatchDomEvent: makeDomDispatcher(),
    ...extraDeps,
  });
  return { root, a, a1, b, b1, router };
}

test('M1064 R1: pointerdown buttons defaults to active button mask per button and tracks pressed buttons on move boundaries', () => {
  const { a1, b1, router } = setup();
  for (const pointerType of ['mouse', 'touch', 'pen']) {
    const r = router.handleEvent({ type: 'pointerdown', pointerId: 501, pointerType, clientX: 11, clientY: 11 });
    assert.equal(r.event.buttons, 1, `${pointerType} default pointerdown buttons is 1`);
    assert.equal(router.getActivePointer(501).buttons, 1);
    router.handleEvent({ type: 'pointerup', pointerId: 501, pointerType, clientX: 11, clientY: 11 });
  }

  for (const [button, mask] of [[0, 1], [1, 4], [2, 2], [3, 8], [4, 16]]) {
    const r = router.handleEvent({ type: 'pointerdown', pointerId: 502, pointerType: 'mouse', button, clientX: 11, clientY: 11 });
    assert.equal(r.event.buttons, mask, `button=${button} pointerdown buttons=${mask}`);
    assert.equal(r.event.button, button);
    router.handleEvent({ type: 'pointerup', pointerId: 502, pointerType: 'mouse', button, clientX: 11, clientY: 11 });
  }

  const rightDown = router.handleEvent({ type: 'pointerdown', pointerId: 503, pointerType: 'mouse', button: 2, clientX: 11, clientY: 11 });
  assert.equal(rightDown.event.buttons, 2);

  const boundaryLog = [];
  for (const n of [a1, b1]) {
    n.addEventListener('pointerout', (e) => boundaryLog.push(['out', e.buttons]));
    n.addEventListener('pointerover', (e) => boundaryLog.push(['over', e.buttons]));
  }
  const rightMove = router.handleEvent({ type: 'pointermove', pointerId: 503, pointerType: 'mouse', clientX: 21, clientY: 21 });
  assert.equal(rightMove.event.buttons, 2, 'move without explicit buttons inherits held right button mask 2');
  assert.deepEqual(boundaryLog, [['out', 2], ['over', 2]], 'boundary buttons reflect held button mask rather than hardcoded 1');

  const releasedMove = router.handleEvent({ type: 'pointermove', pointerId: 503, pointerType: 'mouse', buttons: 0, clientX: 21, clientY: 21 });
  assert.equal(releasedMove.event.buttons, 0);
  assert.equal(router.getActivePointer(503).buttons, 0);

  router.handleEvent({ type: 'pointerup', pointerId: 503, pointerType: 'mouse', clientX: 21, clientY: 21 });
});

test('M1064 R2: non-primary touch click after pointerup keeps contact isPrimary=false while primary touch stays down', () => {
  const { a1, router } = setup();
  const clicks = [];
  a1.addEventListener('click', (e) => clicks.push(e.isPrimary));

  router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'touch', clientX: 11, clientY: 11 });
  router.handleEvent({ type: 'pointerdown', pointerId: 2, pointerType: 'touch', clientX: 11, clientY: 11 });
  const up2 = router.handleEvent({ type: 'pointerup', pointerId: 2, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(up2.event.isPrimary, false);
  assert.equal(up2.synthesizedClick, null, 'default router does not synthesize click');

  const c2 = router.handleEvent({ type: 'click', pointerId: 2, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(c2.isPrimary, false, 'return isPrimary reuses finger 2 contact primary history');
  assert.equal(c2.event.isPrimary, false, 'event.isPrimary stays false on trailing click');

  router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'touch', clientX: 11, clientY: 11 });
  const c1Late = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(c1Late.event.isPrimary, true, 'finger 1 click reuses its own true history even after lifting');

  const cUnknown = router.handleEvent({ type: 'click', pointerId: 99, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(cUnknown.event.isPrimary, true, 'unknown touch pointerId click with no other active touch falls back to true');

  router.handleEvent({ type: 'pointerdown', pointerId: 5, pointerType: 'touch', clientX: 11, clientY: 11 });
  const cUnknownBusy = router.handleEvent({ type: 'click', pointerId: 100, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(cUnknownBusy.event.isPrimary, false, 'unknown touch pointerId click with another active touch falls back to false');
  router.handleEvent({ type: 'pointerup', pointerId: 5, pointerType: 'touch', clientX: 11, clientY: 11 });

  assert.deepEqual(clicks, [false, true, true, false]);
});

test('M1064 R2b: synthesized click option also preserves non-primary touch isPrimary on pointerup', () => {
  const { a1, router } = setup({ synthesizeClick: true });
  const seen = [];
  a1.addEventListener('click', (e) => seen.push(e.isPrimary));

  router.handleEvent({ type: 'pointerdown', pointerId: 10, pointerType: 'touch', clientX: 11, clientY: 11 });
  router.handleEvent({ type: 'pointerdown', pointerId: 20, pointerType: 'touch', clientX: 11, clientY: 11 });
  const u20 = router.handleEvent({ type: 'pointerup', pointerId: 20, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(u20.synthesizedClick && u20.synthesizedClick.isPrimary, false);
  assert.deepEqual(seen, [false]);
});

test('M1064 R3: pen hover works before pointerdown and after pointerup while only touch move-before-down is rejected', () => {
  const { a1, b1, router } = setup();
  const penMoves = [];
  for (const n of [a1, b1]) n.addEventListener('pointermove', (e) => { if (e.pointerType === 'pen') penMoves.push([n.id, e.buttons, e.isPrimary]); });

  const pre = router.handleEvent({ type: 'pointermove', pointerId: 7, pointerType: 'pen', clientX: 11, clientY: 11 });
  assert.equal(pre.dispatched, true);
  assert.equal(pre.target, a1);
  assert.equal(pre.event.buttons, 0);

  router.handleEvent({ type: 'pointerdown', pointerId: 7, pointerType: 'pen', clientX: 11, clientY: 11 });
  assert.equal(router.hasPointerCapture(7), true);
  const up = router.handleEvent({ type: 'pointerup', pointerId: 7, pointerType: 'pen', clientX: 21, clientY: 21 });
  assert.equal(up.dispatched, true);
  assert.equal(router.hasPointerCapture(7), false, 'pen implicit capture released on pointerup');

  const post = router.handleEvent({ type: 'pointermove', pointerId: 7, pointerType: 'pen', clientX: 21, clientY: 21 });
  assert.equal(post.dispatched, true, 'pen hover pointermove after pointerup still dispatches');
  assert.equal(post.target, b1, 'pen hover after pointerup tracks uncaptured hit target');
  assert.equal(router.getHoverTarget(7, 'pen'), b1);

  const touchNoDown = router.handleEvent({ type: 'pointermove', pointerId: 7, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(touchNoDown.dispatched, false);
  assert.equal(touchNoDown.blockedReason, 'inactive-pointer');
  assert.ok(penMoves.length >= 2 && penMoves[penMoves.length - 1][0] === 'B1');
});

test('M1064 R4: releasePointerCapture releases implicit capture permanently for the contact and hasPointerCapture agrees', () => {
  const { a1, b1, router } = setup();

  router.handleEvent({ type: 'pointerdown', pointerId: 5, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(a1.hasPointerCapture(5), true, 'target.hasPointerCapture reflects implicit capture');
  assert.equal(router.hasPointerCapture(a1, 5), true);
  assert.equal(router.hasPointerCapture(5), true);

  assert.equal(a1.releasePointerCapture(5), true, 'element releasePointerCapture releases implicit capture');
  assert.equal(a1.hasPointerCapture(5), false);
  assert.equal(router.hasPointerCapture(a1, 5), false);
  assert.equal(router.hasPointerCapture(5), false);
  assert.equal(router.releasePointerCapture(a1, 5), false, 'second release is a no-op returning false');

  const mAfterRelease = router.handleEvent({ type: 'pointermove', pointerId: 5, pointerType: 'touch', clientX: 21, clientY: 21 });
  assert.equal(mAfterRelease.target, b1, 'move after implicit release goes to hit target B1 rather than down target A1');
  assert.equal(router.hasPointerCapture(5), false, 'implicit capture is not re-created on move after explicit release');

  assert.equal(router.setPointerCapture(b1, 5), true);
  assert.equal(b1.hasPointerCapture(5), true);
  assert.equal(router.releasePointerCapture(b1, 5), true);
  assert.equal(b1.hasPointerCapture(5), false);
  assert.equal(a1.hasPointerCapture(5), false, 'releasing explicit capture does not resurrect down target implicit capture');
  const m2 = router.handleEvent({ type: 'pointermove', pointerId: 5, pointerType: 'touch', clientX: 21, clientY: 21 });
  assert.equal(m2.target, b1, 'move stays on uncaptured hit target, not implicit down target A1');

  router.handleEvent({ type: 'pointerup', pointerId: 5, pointerType: 'touch', clientX: 21, clientY: 21 });

  router.handleEvent({ type: 'pointerdown', pointerId: 6, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(router.hasPointerCapture(6), true, 'new contact pointerId gets fresh implicit capture');
  assert.equal(router.releasePointerCapture(6), true, 'router releasePointerCapture by pointerId releases implicit capture');
  assert.equal(router.hasPointerCapture(6), false);
  router.handleEvent({ type: 'pointerup', pointerId: 6, pointerType: 'touch', clientX: 11, clientY: 11 });
});

test('M1064 R4b: implicit capture is already active inside pointerdown listeners and released cleanly on up', () => {
  const { a1, router } = setup();
  const seq = [];
  let sawInDown = false;
  let sawRouterInDown = false;
  a1.addEventListener('pointerdown', (e) => {
    seq.push('pointerdown');
    sawInDown = e.target.hasPointerCapture(e.pointerId);
    sawRouterInDown = router.hasPointerCapture(e.target, e.pointerId);
  });
  for (const t of ['gotpointercapture', 'lostpointercapture', 'pointerup']) {
    a1.addEventListener(t, () => seq.push(t));
  }

  router.handleEvent({ type: 'pointerdown', pointerId: 15, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.equal(sawInDown, true, 'e.target.hasPointerCapture true inside pointerdown listener');
  assert.equal(sawRouterInDown, true, 'router.hasPointerCapture true inside pointerdown listener');
  router.handleEvent({ type: 'pointerup', pointerId: 15, pointerType: 'touch', clientX: 11, clientY: 11 });
  assert.deepEqual(seq, ['pointerdown', 'gotpointercapture', 'pointerup', 'lostpointercapture']);
});

test('M1064 R5: synthesized and direct boundary events agree on cancelable, composed, bubbles and order', () => {
  const { root, a, a1, b1, router } = setup();
  const attrs = [];
  const order = [];
  for (const n of [root, a, a1, b1]) {
    for (const t of ['pointerover', 'pointerout', 'pointerenter', 'pointerleave']) {
      n.addEventListener(t, (e) => {
        attrs.push([e.type, e.bubbles, e.cancelable, e.composed]);
        if (n === b1 || n === a1) order.push(e.type);
      });
    }
  }

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 11, clientY: 11 });
  order.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 21, clientY: 21 });
  assert.deepEqual(order, ['pointerout', 'pointerleave', 'pointerover', 'pointerenter'], 'synthesized order is out -> leave -> over -> enter');

  attrs.length = 0;
  router.handleEvent({ type: 'pointerover', pointerId: 1, pointerType: 'mouse', clientX: 21, clientY: 21, targetShell: b1 });
  router.handleEvent({ type: 'pointerout', pointerId: 1, pointerType: 'mouse', clientX: 11, clientY: 11, targetShell: b1, relatedTarget: a1 });
  router.handleEvent({ type: 'pointerenter', pointerId: 1, pointerType: 'mouse', clientX: 11, clientY: 11, targetShell: a1 });
  router.handleEvent({ type: 'pointerleave', pointerId: 1, pointerType: 'mouse', clientX: 21, clientY: 21, targetShell: a1, relatedTarget: b1 });

  const byType = new Map(attrs.map((row) => [row[0], row]));
  assert.deepEqual(byType.get('pointerover'), ['pointerover', true, true, true]);
  assert.deepEqual(byType.get('pointerout'), ['pointerout', true, true, true]);
  assert.deepEqual(byType.get('pointerenter'), ['pointerenter', false, false, false]);
  assert.deepEqual(byType.get('pointerleave'), ['pointerleave', false, false, false]);

  const expected = {
    pointerover: [true, true, true],
    pointerout: [true, true, true],
    pointerenter: [false, false, false],
    pointerleave: [false, false, false],
  };
  for (const [type, bubbles, cancelable, composed] of attrs) {
    assert.deepEqual([bubbles, cancelable, composed], expected[type], `${type} flags consistent between paths`);
  }
});

test('M1064 R6: click dedupe does not swallow direct boundary events within dedupe window', () => {
  let clock = 1000;
  const { a, a1, b, b1, router } = setup({ synthesizeClick: true, now: () => clock });
  const log = [];
  for (const n of [a, a1, b, b1]) {
    for (const t of ['pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'click']) {
      n.addEventListener(t, (e) => { if (e.target === n) log.push([t, n.id]); });
    }
  }

  const down = router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(down.dispatched, true);
  const up = router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.ok(up.synthesizedClick, 'pointerup synthesized click');
  assert.deepEqual(log.filter(([t]) => t === 'click'), [['click', 'A']]);

  clock += 50;

  const out = router.handleEvent({ type: 'pointerout', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: a, relatedTarget: null });
  assert.equal(out.dispatched, true, 'direct pointerout within dedupe window dispatches');
  assert.notEqual(out.deduped, true);
  assert.equal(router.getHoverTarget(1, 'mouse'), null, 'pointerout clears hover to relatedTarget null');

  const leave = router.handleEvent({ type: 'pointerleave', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: a, relatedTarget: null });
  assert.equal(leave.dispatched, true, 'direct pointerleave within dedupe window dispatches');
  assert.notEqual(leave.deduped, true);

  const over = router.handleEvent({ type: 'pointerover', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: a });
  assert.equal(over.dispatched, true, 'direct pointerover within dedupe window dispatches');
  assert.equal(router.getHoverTarget(1, 'mouse'), a);

  const enter = router.handleEvent({ type: 'pointerenter', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: a });
  assert.equal(enter.dispatched, true, 'direct pointerenter within dedupe window dispatches');
  assert.equal(router.getHoverTarget(1, 'mouse'), a);

  assert.ok(log.some(([t, id]) => t === 'pointerout' && id === 'A'));
  assert.ok(log.some(([t, id]) => t === 'pointerleave' && id === 'A'));
  assert.ok(log.some(([t, id]) => t === 'pointerover' && id === 'A'));
  assert.ok(log.some(([t, id]) => t === 'pointerenter' && id === 'A'));

  const dup = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 });
  assert.equal(dup.deduped, true, 'trailing duplicate click still deduped');
  assert.equal(dup.blockedReason, 'duplicate-click-deduped');
  assert.notEqual(dup.dispatched, true);
});
