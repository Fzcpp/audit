import test from 'node:test';
import assert from 'node:assert/strict';

import { collectAll, ev, makeHarness, names, rect } from './helpers.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

function scene(bridgeOptions = {}) {
  const h = makeHarness({ bridge: bridgeOptions });
  h.d.body.innerHTML = [
    '<div id="container">',
    '  <button id="b1">One</button>',
    '  <button id="b2">Two</button>',
    '</div>',
    '<div id="outside">Out</div>',
  ].join('');
  h.container = h.d.getElementById('container');
  h.b1 = h.d.getElementById('b1');
  h.b2 = h.d.getElementById('b2');
  h.outside = h.d.getElementById('outside');
  h.setRect(h.container, rect(0, 0, 200, 60));
  h.setRect(h.b1, rect(0, 0, 80, 30));
  h.setRect(h.b2, rect(100, 0, 80, 30));
  h.setRect(h.outside, rect(300, 0, 80, 30));
  h.d.flushDirtyBatch();
  return h;
}

function batchOf(doc) {
  return doc.flushDirtyBatch().map((r) => [r.node, r.mask]);
}

function hasMask(batch, node, bit) {
  return batch.some(([n, mask]) => n === node && (mask & bit) !== 0);
}

test('hover pseudo-state syncs on pointermove enter, move, leave and miss with PSEUDO_CLASS dirty', () => {
  const h = scene();
  h.bridge.handleInput(ev('pointermove', 20, 10, { pointerId: 1 }));
  let st = h.bridge.getState();
  assert.ok(st.hovered === h.b1);
  assert.deepEqual(st.hoverChain, [h.b1, h.container, h.d.body, h.d.documentElement]);
  assert.equal(h.b1._hasPseudo('hover'), true);
  assert.equal(h.container._hasPseudo('hover'), true);
  assert.equal(h.d.body._hasPseudo('hover'), true);
  assert.equal(h.d.documentElement._hasPseudo('hover'), true);
  assert.equal(h.b2._hasPseudo('hover'), false);
  assert.equal(h.b1.matches(':hover'), true);
  assert.equal(h.outside.matches(':hover'), false);
  assert.equal(h.d.querySelectorAll(':hover').length, 4);
  let batch = batchOf(h.d);
  assert.equal(batch.length, 4);
  for (const node of [h.b1, h.container, h.d.body, h.d.documentElement]) {
    assert.equal(hasMask(batch, node, DIRTY.PSEUDO_CLASS), true);
  }

  h.bridge.handleInput(ev('pointermove', 22, 12, { pointerId: 1 }));
  assert.equal(h.d.dirtyPendingCount, 0, 'moving within the same hover chain does not enqueue dirty');
  assert.ok(h.bridge.getState().hovered === h.b1);

  h.bridge.handleInput(ev('pointermove', 120, 10, { pointerId: 1 }));
  st = h.bridge.getState();
  assert.ok(st.hovered === h.b2);
  assert.deepEqual(st.hoverChain, [h.b2, h.container, h.d.body, h.d.documentElement]);
  assert.equal(h.b1._hasPseudo('hover'), false);
  assert.equal(h.b2._hasPseudo('hover'), true);
  assert.equal(h.container._hasPseudo('hover'), true);
  batch = batchOf(h.d);
  assert.deepEqual(batch.map(([n]) => n), [h.b1, h.b2]);
  assert.equal(batch.every(([, mask]) => (mask & DIRTY.PSEUDO_CLASS) !== 0), true);

  h.bridge.handleInput(ev('pointermove', 330, 10, { pointerId: 1 }));
  st = h.bridge.getState();
  assert.ok(st.hovered === h.outside);
  assert.deepEqual(st.hoverChain, [h.outside, h.d.body, h.d.documentElement]);
  assert.equal(h.container._hasPseudo('hover'), false);
  assert.equal(h.b2._hasPseudo('hover'), false);
  assert.equal(h.outside._hasPseudo('hover'), true);
  batch = batchOf(h.d);
  assert.equal(batch.some(([n]) => n === h.outside), true);
  assert.equal(batch.some(([n]) => n === h.container), true);

  h.bridge.handleInput(ev('pointermove', 50, 50, { pointerId: 1 }));
  st = h.bridge.getState();
  assert.ok(st.hovered === h.container);
  assert.equal(h.outside._hasPseudo('hover'), false);
  assert.equal(h.container._hasPseudo('hover'), true);
  batchOf(h.d);

  h.bridge.handleInput(ev('pointermove', 900, 300, { pointerId: 1 }));
  st = h.bridge.getState();
  assert.equal(st.hovered, null);
  assert.deepEqual(st.hoverChain, []);
  assert.equal(h.container._hasPseudo('hover'), false);
  assert.equal(h.d.body._hasPseudo('hover'), false);
  assert.equal(h.d.documentElement._hasPseudo('hover'), false);
  assert.equal(st.lastHit, null);
  assert.equal(st.stats.misses, 1);
});

test('hover also syncs from explicit mouse events and clears at the document boundary', () => {
  const h = scene();
  h.bridge.handleInput(ev('mousemove', 20, 10));
  assert.ok(h.bridge.getState().hovered === h.b1);
  assert.equal(h.b1._hasPseudo('hover'), true);
  h.bridge.handleInput(ev('mousemove', 900, 900));
  assert.equal(h.bridge.getState().hovered, null);
  assert.equal(h.b1._hasPseudo('hover'), false);
  assert.equal(h.container._hasPseudo('hover'), false);
});

test('active pseudo-state syncs on pointerdown/up and is queryable via :active', () => {
  const h = scene();
  h.bridge.handleInput(ev('pointerdown', 20, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  let st = h.bridge.getState();
  assert.deepEqual(st.activeChain, [h.b1, h.container, h.d.body, h.d.documentElement]);
  assert.equal(h.b1._hasPseudo('active'), true);
  assert.equal(h.container._hasPseudo('active'), true);
  assert.equal(h.d.querySelectorAll(':active').length, 4);
  let batch = batchOf(h.d);
  for (const node of [h.b1, h.container, h.d.body, h.d.documentElement]) {
    assert.equal(hasMask(batch, node, DIRTY.PSEUDO_CLASS), true);
  }
  h.bridge.handleInput(ev('pointerup', 20, 10, { pointerId: 1, buttons: 0, timeStamp: 1010 }));
  st = h.bridge.getState();
  assert.deepEqual(st.activeChain, []);
  assert.equal(h.b1._hasPseudo('active'), false);
  assert.equal(h.container._hasPseudo('active'), false);
  assert.equal(h.d.querySelectorAll(':active').length, 0);
  batch = batchOf(h.d);
  assert.equal(batch.length, 4);
  assert.equal(batch.every(([, mask]) => (mask & DIRTY.PSEUDO_CLASS) !== 0), true);
});

test('active pseudo-state is applied even when pointerdown is defaultPrevented, and cleared on cancel', () => {
  const h = scene();
  h.b1.addEventListener('pointerdown', (e) => e.preventDefault(), { once: true });
  assert.equal(h.bridge.handleInput(ev('pointerdown', 20, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 })), false);
  assert.equal(h.b1._hasPseudo('active'), true);
  assert.equal(h.bridge.handleInput(ev('pointercancel', 20, 10, { pointerId: 1, buttons: 0, timeStamp: 1004 })), true);
  assert.equal(h.b1._hasPseudo('active'), false);
  assert.equal(h.bridge.getState().activeChain.length, 0);
});

test('touch hover is set on touchstart and cleared on touchend when no touch press remains', () => {
  const h = scene();
  h.bridge.handleInput({ type: 'touchstart', x: 20, y: 10, identifier: 5, buttons: 1, timeStamp: 1000 });
  assert.ok(h.bridge.getState().hovered === h.b1);
  assert.equal(h.b1._hasPseudo('hover'), true);
  h.bridge.handleInput({ type: 'touchstart', x: 120, y: 10, identifier: 6, buttons: 1, timeStamp: 1004 });
  assert.ok(h.bridge.getState().hovered === h.b2);
  h.bridge.handleInput({ type: 'touchend', x: 20, y: 10, identifier: 5, buttons: 0, timeStamp: 1010 });
  assert.ok(h.bridge.getState().hovered === h.b2, 'second touch still down keeps hover');
  h.bridge.handleInput({ type: 'touchend', x: 120, y: 10, identifier: 6, buttons: 0, timeStamp: 1014 });
  assert.equal(h.bridge.getState().hovered, null);
  assert.equal(h.b1._hasPseudo('hover'), false);
  assert.equal(h.b2._hasPseudo('hover'), false);
});

function focusScene(bridgeOptions = {}) {
  const h = makeHarness({ bridge: bridgeOptions });
  h.d.body.innerHTML = [
    '<div id="wrap">',
    '  <button id="btn"><span id="label">Go</span></button>',
    '  <button id="other">Other</button>',
    '</div>',
    '<div id="plain">Plain</div>',
  ].join('');
  h.wrap = h.d.getElementById('wrap');
  h.btn = h.d.getElementById('btn');
  h.label = h.d.getElementById('label');
  h.other = h.d.getElementById('other');
  h.plain = h.d.getElementById('plain');
  h.setRect(h.wrap, rect(0, 0, 300, 100));
  h.setRect(h.btn, rect(0, 0, 100, 50));
  h.setRect(h.label, rect(10, 10, 40, 20));
  h.setRect(h.other, rect(120, 0, 100, 50));
  h.setRect(h.plain, rect(0, 60, 100, 30));
  h.d.flushDirtyBatch();
  return h;
}

test('pointerdown focuses nearest focusable ancestor, dispatches focus/blur and syncs :focus', () => {
  const h = focusScene();
  const log = [];
  h.btn.addEventListener('focus', (e) => log.push(['focus', e.target, h.d.activeElement]));
  h.btn.addEventListener('blur', (e) => log.push(['blur', e.target, h.d.activeElement]));
  h.other.addEventListener('focus', (e) => log.push(['focus-other', e.target, h.d.activeElement]));
  h.other.addEventListener('blur', (e) => log.push(['blur-other', e.target, h.d.activeElement]));
  h.btn.addEventListener('click', () => log.push(['click-btn']));

  assert.equal(h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 })), true);
  assert.ok(h.d.activeElement === h.btn);
  assert.equal(h.btn._hasPseudo('focus'), true);
  assert.equal(h.label._hasPseudo('focus'), false);
  assert.equal(log.filter((l) => l[0] === 'focus').length, 1);
  assert.ok(log[0][1] === h.btn);
  assert.ok(log[0][2] === h.btn, 'activeElement already updated inside focus listener');
  assert.equal(h.btn.matches(':focus'), true);
  let batch = batchOf(h.d);
  assert.equal(hasMask(batch, h.btn, DIRTY.PSEUDO_CLASS), true);

  h.bridge.handleInput(ev('pointerup', 20, 20, { pointerId: 1, buttons: 0, timeStamp: 1010 }));
  assert.ok(h.d.activeElement === h.btn);
  assert.equal(log.some((l) => l[0] === 'click-btn'), true);
  log.length = 0;

  h.bridge.handleInput(ev('pointerdown', 150, 20, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  assert.ok(h.d.activeElement === h.other);
  assert.equal(h.btn._hasPseudo('focus'), false);
  assert.equal(h.other._hasPseudo('focus'), true);
  assert.deepEqual(log.map((l) => l[0]), ['blur', 'focus-other']);
  assert.ok(log[0][1] === h.btn);
  assert.ok(log[0][2] === h.d.body, 'activeElement already reset inside blur listener');
  assert.ok(log[1][1] === h.other);
  assert.ok(log[1][2] === h.other);
  h.bridge.handleInput(ev('pointerup', 150, 20, { pointerId: 1, buttons: 0, timeStamp: 2010 }));
  log.length = 0;

  h.bridge.handleInput(ev('pointerdown', 20, 70, { pointerId: 1, buttons: 1, timeStamp: 3000 }));
  assert.ok(h.d.activeElement === h.d.body);
  assert.equal(h.other._hasPseudo('focus'), false);
  assert.deepEqual(log.map((l) => l[0]), ['blur-other']);
  assert.ok(log[0][2] === h.d.body);
  h.bridge.handleInput(ev('pointerup', 20, 70, { pointerId: 1, buttons: 0, timeStamp: 3010 }));
});

test('focus rules: preventDefault, right button, disabled targets and anchor via span', () => {
  const h = makeHarness();
  h.d.body.innerHTML = [
    '<button id="a">A</button>',
    '<button id="b" disabled>B</button>',
    '<div id="d" tabindex="-1">D</div>',
    '<a id="link" href="#x"><span id="linkText">Go</span></a>',
  ].join('');
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  const d = h.d.getElementById('d');
  const link = h.d.getElementById('link');
  const linkText = h.d.getElementById('linkText');
  h.setRect(a, rect(0, 0, 80, 30));
  h.setRect(b, rect(100, 0, 80, 30));
  h.setRect(d, rect(200, 0, 80, 30));
  h.setRect(link, rect(300, 0, 80, 30));
  h.setRect(linkText, rect(310, 10, 40, 20));

  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  assert.ok(h.d.activeElement === a);
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1005 }));

  h.bridge.handleInput(ev('pointerdown', 110, 10, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  assert.ok(h.d.activeElement === h.d.body, 'disabled button cannot receive focus, previous blurs');
  assert.equal(a._hasPseudo('focus'), false);
  assert.equal(b._hasPseudo('focus'), false);
  h.bridge.handleInput(ev('pointerup', 110, 10, { pointerId: 1, buttons: 0, timeStamp: 2005 }));

  h.bridge.handleInput(ev('pointerdown', 210, 10, { pointerId: 1, buttons: 1, timeStamp: 3000 }));
  assert.ok(h.d.activeElement === d, 'negative tabindex is programmatically focusable');
  assert.equal(d._hasPseudo('focus'), true);
  h.bridge.handleInput(ev('pointerup', 210, 10, { pointerId: 1, buttons: 0, timeStamp: 3005 }));

  a.addEventListener('pointerdown', (e) => e.preventDefault(), { once: true });
  assert.equal(h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 4000 })), false);
  assert.ok(h.d.activeElement === d, 'prevented pointerdown keeps existing focus');
  assert.equal(d._hasPseudo('focus'), true);
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 4005 }));

  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 2, button: 2, timeStamp: 5000 }));
  assert.ok(h.d.activeElement === d, 'secondary button does not move focus');
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, button: 2, timeStamp: 5005 }));

  h.bridge.handleInput(ev('pointerdown', 320, 20, { pointerId: 1, buttons: 1, timeStamp: 6000 }));
  assert.ok(h.d.activeElement === link, 'clicking a span inside an anchor focuses the anchor');
  assert.equal(link._hasPseudo('focus'), true);
  h.bridge.handleInput(ev('pointerup', 320, 20, { pointerId: 1, buttons: 0, timeStamp: 6005 }));
});

test('keydown/keyup target activeElement, then bubble to document and defaultView', () => {
  const h = focusScene();
  const log = [];
  h.btn.addEventListener('keydown', (e) => log.push(['btn-down', e.target, e.key, e.code, e.repeat, e.ctrlKey, e.shiftKey, e.altKey, e.metaKey]));
  h.btn.addEventListener('keyup', (e) => log.push(['btn-up', e.target, e.key]));
  h.d.addEventListener('keydown', (e) => log.push(['doc-down', e.target, e.eventPhase]));
  h.d.addEventListener('keyup', (e) => log.push(['doc-up', e.target]));
  h.d.addEventListener('keydown', (e) => log.push(['doc-cap', e.target, e.eventPhase]), true);

  h.bridge.handleInput(ev('keydown', 0, 0, {
    key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: true, altKey: true, metaKey: true, repeat: true, timeStamp: 5000,
  }));
  h.bridge.handleInput(ev('keyup', 0, 0, { key: 'a', code: 'KeyA', timeStamp: 5050 }));
  assert.deepEqual(log, [
    ['doc-cap', h.d.body, 1],
    ['doc-down', h.d.body, 3],
    ['doc-up', h.d.body],
  ]);

  log.length = 0;
  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 6000 }));
  h.bridge.handleInput(ev('pointerup', 20, 20, { pointerId: 1, buttons: 0, timeStamp: 6005 }));
  assert.ok(h.d.activeElement === h.btn);
  log.length = 0;
  h.bridge.handleInput(ev('keydown', 0, 0, { key: 'b', code: 'KeyB', timeStamp: 7000 }));
  h.bridge.handleInput(ev('keyup', 0, 0, { key: 'b', code: 'KeyB', timeStamp: 7040 }));
  assert.deepEqual(log, [
    ['doc-cap', h.btn, 1],
    ['btn-down', h.btn, 'b', 'KeyB', false, false, false, false, false],
    ['doc-down', h.btn, 3],
    ['btn-up', h.btn, 'b'],
    ['doc-up', h.btn],
  ]);
  const viewEntry = h.view.log[h.view.log.length - 1];
  assert.equal(viewEntry.type, 'keyup');
  assert.ok(viewEntry.target === h.btn, 'defaultView receives the bubbling event with original target');
  assert.ok(viewEntry.currentTarget === h.view);
  const st = h.bridge.getState();
  assert.equal(st.stats.keydown, 2);
  assert.equal(st.stats.keyup, 2);
});

test('keyboard target falls back to body when activeElement is non-focusable, and uses tabindex=-1 elements', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="plain">P</div><div id="neg" tabindex="-1">N</div>';
  const plain = h.d.getElementById('plain');
  const neg = h.d.getElementById('neg');
  const targets = [];
  h.d.addEventListener('keydown', (e) => targets.push(e.target));
  h.bridge.handleInput(ev('keydown', 0, 0, { key: 'x' }));
  assert.ok(targets[0] === h.d.body, 'initial activeElement is body');
  h.d.activeElement = plain;
  h.bridge.handleInput(ev('keydown', 0, 0, { key: 'y' }));
  assert.ok(targets[1] === h.d.body, 'non-focusable activeElement falls back to body');
  h.d.activeElement = neg;
  h.bridge.handleInput(ev('keydown', 0, 0, { key: 'z' }));
  assert.ok(targets[2] === neg, 'tabindex=-1 element is focusable and receives keys');
});

test('Tab and Shift+Tab cycle focus in tab order, wrap, skip disabled/hidden/negative and honor preventDefault', () => {
  const h = makeHarness();
  h.d.body.innerHTML = [
    '<button id="b1" tabindex="2">B1</button>',
    '<button id="b2">B2</button>',
    '<input id="i1">',
    '<button id="b3" disabled>B3</button>',
    '<div id="hiddenWrap" hidden><button id="bh">BH</button></div>',
    '<button id="bneg" tabindex="-1">BN</button>',
    '<button id="b4" tabindex="1">B4</button>',
    '<a id="link" href="#x">L</a>',
  ].join('');
  const b1 = h.d.getElementById('b1');
  const b2 = h.d.getElementById('b2');
  const i1 = h.d.getElementById('i1');
  const b4 = h.d.getElementById('b4');
  const link = h.d.getElementById('link');
  const bneg = h.d.getElementById('bneg');
  const focusLog = [];
  const blurLog = [];
  for (const el of [b1, b2, i1, b4, link]) {
    el.addEventListener('focus', () => focusLog.push(el.id));
    el.addEventListener('blur', () => blurLog.push(el.id));
  }
  const tab = (shiftKey = false) => h.bridge.handleInput(ev('keydown', 0, 0, { key: 'Tab', code: 'Tab', shiftKey, timeStamp: 1000 }));

  assert.equal(tab(), true);
  assert.ok(h.d.activeElement === b4);
  assert.equal(b4._hasPseudo('focus'), true);
  assert.equal(tab(), true);
  assert.ok(h.d.activeElement === b1);
  assert.equal(b4._hasPseudo('focus'), false);
  assert.equal(b1._hasPseudo('focus'), true);
  assert.equal(tab(), true);
  assert.ok(h.d.activeElement === b2);
  assert.equal(tab(), true);
  assert.ok(h.d.activeElement === i1);
  assert.equal(tab(), true);
  assert.ok(h.d.activeElement === link);
  assert.equal(tab(), true);
  assert.ok(h.d.activeElement === b4, 'Tab wraps to first element');
  assert.equal(tab(true), true);
  assert.ok(h.d.activeElement === link, 'Shift+Tab wraps to last element');
  assert.equal(tab(true), true);
  assert.ok(h.d.activeElement === i1);
  assert.deepEqual(focusLog, ['b4', 'b1', 'b2', 'i1', 'link', 'b4', 'link', 'i1']);
  assert.deepEqual(blurLog, ['b4', 'b1', 'b2', 'i1', 'link', 'b4', 'link']);

  bneg.focus();
  assert.equal(tab(), true);
  // M637：列表外可聚焦元素按 DOM 序推出相邻停靠点，不再一律回绕首项。
  // bneg 在 DOM 上位于 b4 之前、零位段之后，前进落到 link（零位段 DOM 次项）。
  assert.ok(h.d.activeElement === link, 'current not in tab order advances to the DOM-order neighbour');
  bneg.focus();
  assert.equal(tab(true), true);
  assert.ok(h.d.activeElement === i1, 'current not in tab order (backward) retreats to the DOM-order predecessor');

  const before = h.d.activeElement;
  let prevented = false;
  h.d.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !prevented) {
      prevented = true;
      e.preventDefault();
    }
  });
  assert.equal(tab(), false);
  assert.ok(h.d.activeElement === before, 'preventDefault on Tab suppresses focus movement');
  const st = h.bridge.getState();
  assert.equal(st.stats.tabMoves, 10);
});

test('Enter and Space activate focused button-like controls with detail 0 click', () => {
  const h = makeHarness();
  h.d.body.innerHTML = [
    '<button id="btn">Go</button>',
    '<a id="link" href="#x">Link</a>',
    '<div id="roleBtn" role="button" tabindex="0">Role</div>',
    '<div id="plain" tabindex="0">Plain</div>',
  ].join('');
  const btn = h.d.getElementById('btn');
  const link = h.d.getElementById('link');
  const roleBtn = h.d.getElementById('roleBtn');
  const plain = h.d.getElementById('plain');
  h.setRect(btn, rect(0, 0, 80, 30));
  h.setRect(link, rect(100, 0, 80, 30));
  h.setRect(roleBtn, rect(200, 0, 80, 30));
  h.setRect(plain, rect(300, 0, 80, 30));
  const clicks = [];
  h.d.addEventListener('click', (e) => clicks.push([e.target, e.detail, e.fromKeyboard, e.bubbles, e.cancelable]));
  const focusViaPointer = (x, y, t) => {
    h.bridge.handleInput(ev('pointerdown', x, y, { pointerId: 1, buttons: 1, timeStamp: t }));
    h.bridge.handleInput(ev('pointerup', x, y, { pointerId: 1, buttons: 0, timeStamp: t + 5 }));
  };
  const key = (keyName, extra = {}) => h.bridge.handleInput(ev('keydown', 0, 0, { key: keyName, timeStamp: 5000, ...extra }));

  focusViaPointer(10, 10, 1000);
  clicks.length = 0;
  assert.equal(key('Enter'), true);
  assert.deepEqual(clicks, [[btn, 0, true, true, true]]);

  clicks.length = 0;
  assert.equal(key(' '), true);
  assert.deepEqual(clicks, [], 'M722: Space activates on keyup, not keydown');
  h.bridge.handleInput(ev('keyup', 0, 0, { key: ' ', timeStamp: 5001 }));
  assert.deepEqual(clicks, [[btn, 0, true, true, true]], 'Space keyup activates the button');

  clicks.length = 0;
  assert.equal(key('Spacebar', { code: 'Space' }), true);
  h.bridge.handleInput(ev('keyup', 0, 0, { key: 'Spacebar', code: 'Space', timeStamp: 5002 }));
  assert.deepEqual(clicks, [[btn, 0, true, true, true]]);

  clicks.length = 0;
  key('Enter', { repeat: true });
  assert.deepEqual(clicks, [], 'repeated keydown does not re-activate');

  clicks.length = 0;
  const oncePrevent = (e) => e.preventDefault();
  btn.addEventListener('keydown', oncePrevent, { once: true });
  assert.equal(key('Enter'), false);
  assert.deepEqual(clicks, [], 'preventDefault on keydown suppresses activation');

  clicks.length = 0;
  key('a');
  assert.deepEqual(clicks, []);

  h.bridge.handleInput(ev('keyup', 0, 0, { key: 'Enter', timeStamp: 5100 }));
  assert.deepEqual(clicks, [], 'keyup never activates');

  focusViaPointer(110, 10, 2000);
  clicks.length = 0;
  key('Enter');
  assert.deepEqual(clicks, [[link, 0, true, true, true]]);

  focusViaPointer(210, 10, 3000);
  clicks.length = 0;
  key(' ');
  assert.deepEqual(clicks, [], 'M722: Space on role=button waits for keyup');
  h.bridge.handleInput(ev('keyup', 0, 0, { key: ' ', timeStamp: 5003 }));
  assert.deepEqual(clicks, [[roleBtn, 0, true, true, true]]);

  focusViaPointer(310, 10, 4000);
  clicks.length = 0;
  key('Enter');
  assert.deepEqual(clicks, [], 'focusable non-activatable element does not synthesize click');
  assert.equal(h.bridge.getState().stats.keyboardClicks, 5);
});

test('keyboard clicks do not disturb pointer click detail counting', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<button id="btn">Go</button>';
  const btn = h.d.getElementById('btn');
  h.setRect(btn, rect(0, 0, 100, 50));
  const details = [];
  btn.addEventListener('click', (e) => details.push([e.detail, e.fromKeyboard === true]));
  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointerup', 20, 20, { pointerId: 1, buttons: 0, timeStamp: 1010 }));
  h.bridge.handleInput(ev('keydown', 0, 0, { key: 'Enter', timeStamp: 1020 }));
  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 1030 }));
  h.bridge.handleInput(ev('pointerup', 20, 20, { pointerId: 1, buttons: 0, timeStamp: 1040 }));
  assert.deepEqual(details, [[1, false], [0, true], [2, false]]);
});

test('wheel dispatches deltaX/deltaY/deltaMode with modifiers, bubbles and honors preventDefault', () => {
  const h = scene();
  const log = [];
  h.b1.addEventListener('wheel', (e) => log.push(['btn', e.target, e.deltaX, e.deltaY, e.deltaMode, e.x, e.y, e.ctrlKey, e.shiftKey, e.altKey, e.metaKey, e.pointerId, e.bubbles, e.cancelable, e.defaultPrevented]));
  h.d.addEventListener('wheel', (e) => log.push(['doc', e.target]));
  const ok = h.bridge.handleInput(ev('wheel', 20, 10, {
    deltaX: 3, deltaY: -12, deltaMode: 1, ctrlKey: true, shiftKey: true, altKey: true, metaKey: true, pointerId: 4, timeStamp: 7000,
  }));
  assert.equal(ok, true);
  assert.equal(log.length, 2);
  assert.deepEqual(log[0], ['btn', h.b1, 3, -12, 1, 20, 10, true, true, true, true, 4, true, true, false]);
  assert.deepEqual(log[1], ['doc', h.b1]);
  const viewEntry = h.view.log[h.view.log.length - 1];
  assert.equal(viewEntry.type, 'wheel');
  assert.ok(viewEntry.target === h.b1);
  let st = h.bridge.getState();
  assert.equal(st.stats.wheel, 1);
  assert.equal(st.lastEvent.type, 'wheel');
  assert.equal(st.lastHit.target, h.b1);

  h.b1.addEventListener('wheel', (e) => e.preventDefault(), { once: true });
  assert.equal(h.bridge.handleInput(ev('wheel', 20, 10, { deltaY: 5, timeStamp: 7010 })), false);
  assert.equal(log[log.length - 1][0], 'doc');
  const canceled = h.view.log[h.view.log.length - 1];
  assert.equal(canceled.event.defaultPrevented, true);

  const prevHover = h.bridge.getState().hovered;
  assert.equal(h.bridge.handleInput(ev('wheel', 900, 900, { deltaY: 1, timeStamp: 7020 })), true);
  st = h.bridge.getState();
  assert.equal(st.lastHit, null);
  assert.equal(st.hovered, prevHover, 'wheel does not change hover state');
  const missWheel = [];
  h.d.documentElement.addEventListener('wheel', (e) => missWheel.push([e.target, e.deltaX, e.deltaY]));
  h.bridge.handleInput(ev('wheel', 900, 900, { deltaY: 2, timeStamp: 7030 }));
  assert.deepEqual(missWheel, [[h.d.documentElement, 0, 2]]);
  assert.equal(h.bridge.getState().stats.wheel, 4);
});

test('connect subscribes platform.onInput, disconnect unsubscribes and clears transient state', () => {
  const h = scene();
  assert.equal(h.platform.record.subscriptions, 0);
  assert.equal(h.bridge.connect(), true);
  assert.equal(h.platform.record.subscriptions, 1);
  assert.equal(h.platform.listenerCount(), 1);
  assert.equal(h.bridge.connect(), false, 'already connected');
  assert.equal(h.platform.record.subscriptions, 1);
  assert.equal(h.bridge.getState().connected, true);

  h.platform.emit(ev('pointermove', 20, 10, { pointerId: 1, timeStamp: 1000 }));
  let st = h.bridge.getState();
  assert.ok(st.hovered === h.b1);
  assert.equal(h.b1._hasPseudo('hover'), true);
  h.platform.emit(ev('pointerdown', 20, 10, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  assert.equal(h.bridge.setPointerCapture(1, h.b1), true);
  assert.equal(h.bridge.getState().pointers.length, 1);
  assert.equal(h.bridge.getState().captures.length, 1);
  assert.equal(h.b1._hasPseudo('active'), true);

  const statsBefore = h.bridge.getState().stats;
  assert.equal(h.bridge.disconnect(), true);
  assert.equal(h.platform.record.unsubscribes, 1);
  assert.equal(h.platform.listenerCount(), 0);
  assert.equal(h.bridge.disconnect(), false);
  st = h.bridge.getState();
  assert.equal(st.connected, false);
  assert.equal(st.pointers.length, 0);
  assert.equal(st.captures.length, 0);
  assert.equal(st.hovered, null);
  assert.equal(st.activeChain.length, 0);
  assert.equal(h.b1._hasPseudo('hover'), false);
  assert.equal(h.b1._hasPseudo('active'), false);

  h.platform.emit(ev('pointermove', 20, 10, { pointerId: 1, timeStamp: 2000 }));
  assert.equal(h.bridge.getState().stats.received, statsBefore.received, 'disconnected bridge ignores platform events');

  assert.equal(h.bridge.connect(), true);
  assert.equal(h.platform.listenerCount(), 1);
  h.platform.emit(ev('pointermove', 120, 10, { pointerId: 1, timeStamp: 3000 }));
  assert.ok(h.bridge.getState().hovered === h.b2);
});

test('connect without platform.onInput throws TypeError and handleInput still works', () => {
  const plain = makeHarness({ noPlatform: true });
  plain.d.body.innerHTML = '<div id="x"></div>';
  const x = plain.d.getElementById('x');
  plain.setRect(x, rect(0, 0, 50, 50));
  const bridge = plain.bridge;
  assert.throws(() => bridge.connect(), TypeError);
  assert.equal(bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 })), true);
  assert.equal(bridge.getState().pointers.length, 1);
  assert.deepEqual(bridge.getState().viewport, { width: 0, height: 0, dpr: 1 });
});

test('dispose unsubscribes, clears pseudos/captures and removes node capture methods', () => {
  const h = scene();
  h.bridge.connect();
  h.platform.emit(ev('pointermove', 20, 10, { pointerId: 1, timeStamp: 1000 }));
  h.platform.emit(ev('pointerdown', 20, 10, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  assert.equal(h.bridge.setPointerCapture(1, h.b1), true);
  assert.equal(typeof h.b1.setPointerCapture, 'function');
  assert.equal(typeof h.b1.releasePointerCapture, 'function');
  assert.equal(typeof h.b1.hasPointerCapture, 'function');
  assert.equal(h.bridge.hasPointerCapture(1, h.b1), true);

  assert.equal(h.bridge.dispose(), true);
  let st = h.bridge.getState();
  assert.equal(st.disposed, true);
  assert.equal(st.connected, false);
  assert.equal(h.platform.listenerCount(), 0);
  assert.equal(h.platform.record.unsubscribes, 1);
  assert.equal(st.pointers.length, 0);
  assert.equal(st.captures.length, 0);
  assert.equal(st.hovered, null);
  assert.equal(st.activeChain.length, 0);
  assert.equal(h.b1._hasPseudo('hover'), false);
  assert.equal(h.b1._hasPseudo('active'), false);
  assert.equal(h.bridge.hasPointerCapture(1, h.b1), false);
  assert.equal(h.b1.setPointerCapture, undefined);
  assert.equal(h.b1.releasePointerCapture, undefined);
  assert.equal(h.b1.hasPointerCapture, undefined);

  const receivedBefore = st.stats.received;
  assert.equal(h.bridge.handleInput(ev('pointermove', 20, 10, { pointerId: 1 })), false);
  assert.equal(h.bridge.getState().stats.received, receivedBefore + 1);
  assert.equal(h.bridge.getState().stats.ignored, 1);
  h.platform.emit(ev('pointerdown', 20, 10, { pointerId: 1, buttons: 1 }));
  assert.equal(h.bridge.getState().stats.received, receivedBefore + 1);
  assert.equal(h.bridge.connect(), false);
  assert.equal(h.bridge.dispose(), false);
  assert.equal(h.bridge.setPointerCapture(1, h.b1), false);
  assert.equal(h.bridge.releasePointerCapture(1, h.b1), false);
  assert.equal(h.bridge.hasPointerCapture(1), false);
  st = h.bridge.getState();
  assert.equal(st.stats.disposes, 1);
  assert.equal(st.stats.disconnects, 1);
});

test('getState returns snapshots whose arrays and stats are immune to caller mutation', () => {
  const h = scene();
  h.bridge.handleInput(ev('pointermove', 20, 10, { pointerId: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointerdown', 20, 10, { pointerId: 1, buttons: 1, timeStamp: 1004 }));
  h.bridge.setPointerCapture(1, h.b1);
  const st = h.bridge.getState();
  for (const key of [
    'connected', 'disposed', 'viewport', 'activeElement', 'hovered', 'hoverChain', 'activeChain',
    'pointers', 'captures', 'lastHit', 'lastClick', 'lastEvent', 'stats',
  ]) {
    assert.ok(key in st, `missing state key ${key}`);
  }
  assert.deepEqual(st.viewport, { width: 1000, height: 700, dpr: 2 });
  assert.ok(st.activeElement === h.b1);
  assert.ok(st.hovered === h.b1);
  assert.equal(st.hoverChain.length, 4);
  assert.equal(st.activeChain.length, 4);
  assert.equal(st.pointers.length, 1);
  assert.equal(st.pointers[0].button, 0);
  assert.equal(st.pointers[0].buttons, 1);
  assert.equal(st.pointers[0].isPrimary, true);
  assert.deepEqual(st.captures.map((c) => [c.pointerId, c.target === h.b1]), [[1, true]]);
  assert.ok(st.lastHit.target === h.b1);
  assert.equal(st.lastHit.x, 20);
  assert.ok(st.lastHit.path.includes(h.container));
  assert.equal(st.lastEvent.type, 'pointerdown');
  assert.equal(typeof st.stats.pointerdown, 'number');

  st.hoverChain.push('junk');
  st.activeChain.length = 0;
  st.pointers.length = 0;
  st.captures.length = 0;
  st.lastHit.path.length = 0;
  st.stats.pointerdown = 999;
  const st2 = h.bridge.getState();
  assert.equal(st2.hoverChain.length, 4);
  assert.equal(st2.activeChain.length, 4);
  assert.equal(st2.pointers.length, 1);
  assert.equal(st2.captures.length, 1);
  assert.ok(st2.lastHit.path.length >= 3);
  assert.equal(st2.stats.pointerdown, 1);
});

test('viewport resolution order: getViewport > viewport > platform.getViewport > defaults', () => {
  const h = scene();
  assert.deepEqual(h.bridge.getState().viewport, { width: 1000, height: 700, dpr: 2 });

  const withObject = makeHarness({ noPlatform: true, bridge: { viewport: { width: 320, height: 240, dpr: 3 } } });
  assert.deepEqual(withObject.bridge.getState().viewport, { width: 320, height: 240, dpr: 3 });

  const withFn = makeHarness({ noPlatform: true, bridge: { viewport: () => ({ width: 640, height: 480, dpr: 1.5 }) } });
  assert.deepEqual(withFn.bridge.getState().viewport, { width: 640, height: 480, dpr: 1.5 });

  const withGetter = makeHarness({
    bridge: {
      viewport: { width: 1, height: 1, dpr: 1 },
      getViewport: () => ({ width: 1280, height: 720, dpr: 1 }),
    },
  });
  assert.deepEqual(withGetter.bridge.getState().viewport, { width: 1280, height: 720, dpr: 1 });

  const bare = makeHarness({ noPlatform: true });
  assert.deepEqual(bare.bridge.getState().viewport, { width: 0, height: 0, dpr: 1 });
});

test('focus transition from an externally focused element enqueues PSEUDO_CLASS dirty for it', () => {
  const h = focusScene();
  h.btn.focus();
  assert.equal(h.d.activeElement, h.btn);
  assert.equal(h.btn._hasPseudo('focus'), true, 'M842: VNode focus() now lands :focus itself (bare focus, no bridge round-trip)');
  batchOf(h.d);

  assert.equal(h.bridge.handleInput(ev('pointerdown', 150, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 })), true);
  assert.equal(h.d.activeElement, h.other);
  assert.equal(h.btn._hasPseudo('focus'), false);
  assert.equal(h.btn.matches(':focus'), false);
  assert.equal(h.other._hasPseudo('focus'), true);
  const batch = batchOf(h.d);
  assert.equal(
    hasMask(batch, h.btn, DIRTY.PSEUDO_CLASS),
    true,
    'previous externally focused element gets PSEUDO_CLASS dirty so :focus styles invalidate',
  );
  assert.equal(hasMask(batch, h.other, DIRTY.PSEUDO_CLASS), true);
});

test('stale :focus pseudo from external blur/focus is reconciled against doc.activeElement', () => {
  const h = focusScene();
  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointerup', 20, 20, { pointerId: 1, buttons: 0, timeStamp: 1005 }));
  assert.equal(h.d.activeElement, h.btn);
  assert.equal(h.btn._hasPseudo('focus'), true);

  h.btn.blur();
  h.other.focus();
  assert.equal(h.d.activeElement, h.other);
  assert.equal(h.btn._hasPseudo('focus'), false, 'blur/focus observer reconciles the stale pseudo immediately');
  assert.equal(h.btn.matches(':focus'), false);
  assert.deepEqual(h.d.querySelectorAll(':focus').map((n) => n.id), ['other']);
  let batch = batchOf(h.d);
  assert.equal(hasMask(batch, h.btn, DIRTY.PSEUDO_CLASS), true, 'stale pseudo clear queues PSEUDO_CLASS dirty');

  h.bridge.handleInput(ev('pointerdown', 20, 20, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  assert.equal(h.d.activeElement, h.btn);
  assert.equal(h.btn._hasPseudo('focus'), true);
  batchOf(h.d);
  h.d.activeElement = h.other;
  h.bridge.handleInput(ev('pointermove', 200, 90, { pointerId: 1, timeStamp: 2004 }));
  assert.equal(h.btn._hasPseudo('focus'), false, 'direct activeElement assignment reconciles on the next input');
  assert.deepEqual(h.d.querySelectorAll(':focus').map((n) => n.id), ['other']);
  batch = batchOf(h.d);
  assert.equal(hasMask(batch, h.btn, DIRTY.PSEUDO_CLASS), true);
});
