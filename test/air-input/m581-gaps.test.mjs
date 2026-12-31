import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/index.mjs';
import { hitTestDocument } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  STYLE_U32, createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { ev, makeHarness, rect } from './helpers.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function hitScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d,
    layout,
    styles,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    style(node, value) {
      styles.set(node, value);
      return node;
    },
    hit(x, y, extra = {}) {
      return hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => styles.get(n) || n.styleRecord || null,
        ...extra,
      });
    },
  };
}

test('M581: doc._transformSideTables translates StyleRecord hits when no input tables given', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="rec"></div>';
  const node = s.d.getElementById('rec');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  node.styleRecord = rec;
  s.set(node, 0, 0, 40, 40);
  s.d._transformSideTables = { transforms: [[1, 0, 0, 1, 60, 0]] };
  assert.equal(s.hit(80, 20).target, node, 'translated position hits via doc side tables');
  assert.equal(s.hit(20, 20), null, 'original position no longer hits');
  assert.equal(s.hit(99.9, 39.9).target, node);
  assert.equal(s.hit(100, 20), null, 'half-open edge preserved');
});

test('M581: explicit input sideTables win over doc._transformSideTables', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="rec"></div>';
  const node = s.d.getElementById('rec');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  node.styleRecord = rec;
  s.set(node, 0, 0, 40, 40);
  s.d._transformSideTables = { transforms: [[1, 0, 0, 1, 60, 0]] };
  const identity = { transforms: [[1, 0, 0, 1, 0, 0]] };
  assert.equal(s.hit(20, 20, { sideTables: identity }).target, node, 'explicit identity tables override doc fallback');
  assert.equal(s.hit(80, 20, { sideTables: identity }), null, 'doc translation must not leak through explicit tables');
});

test('M581: bridge falls back to doc._transformSideTables object and function forms', () => {
  for (const form of ['object', 'function']) {
    const h = makeHarness();
    h.d.body.innerHTML = '<div id="rec"></div>';
    const node = h.d.getElementById('rec');
    const rec = createStyleRecord();
    writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
    node.styleRecord = rec;
    h.setRect(node, rect(0, 0, 40, 40));
    const tables = { transforms: [[1, 0, 0, 1, 60, 0]] };
    h.d._transformSideTables = form === 'function' ? () => tables : tables;
    h.bridge.handleInput(ev('pointermove', 20, 20, { pointerId: 1, timeStamp: 1000 }));
    assert.equal(h.bridge.getState().hovered, null, `${form}: original position misses`);
    h.bridge.handleInput(ev('pointermove', 80, 20, { pointerId: 1, timeStamp: 1004 }));
    assert.equal(h.bridge.getState().hovered, node, `${form}: translated position hits`);
    h.bridge.dispose();
  }
  // explicit bridge options keep priority over the doc fallback
  const h2 = makeHarness({ bridge: { sideTables: { transforms: [[1, 0, 0, 1, 0, 0]] } } });
  h2.d.body.innerHTML = '<div id="rec"></div>';
  const node2 = h2.d.getElementById('rec');
  const rec2 = createStyleRecord();
  writeStyleU32(rec2, STYLE_U32.TRANSFORM_REF, 0);
  node2.styleRecord = rec2;
  h2.setRect(node2, rect(0, 0, 40, 40));
  h2.d._transformSideTables = { transforms: [[1, 0, 0, 1, 60, 0]] };
  h2.bridge.handleInput(ev('pointermove', 20, 20, { pointerId: 1, timeStamp: 2000 }));
  assert.equal(h2.bridge.getState().hovered, node2, 'explicit bridge sideTables win over doc fallback');
  h2.bridge.dispose();
});

test('M581: zero getBoundingClientRect stub falls through to doc layout provider', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  const zero = () => ({
    x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0,
  });
  // Shadow the air-vnode geometry entry with undefined so defaultGetLayoutOf
  // reaches the node's own getBoundingClientRect path (its documented fallback).
  a._layoutRect = undefined;
  a.getBoundingClientRect = zero;
  b._layoutRect = undefined;
  let bCalls = 0;
  b.getBoundingClientRect = () => { bCalls += 1; return zero(); };
  const rects = new Map([
    [a, { x: 0, y: 0, width: 50, height: 50 }],
    [b, { x: 40, y: 0, width: 50, height: 50 }],
  ]);
  d._layoutProvider = (n) => rects.get(n) || null;
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, a, 'provider rect used when gBCR is a zero stub');
  assert.equal(hitTestDocument({ doc: d, x: 45, y: 10 }).target, b, 'later sibling provider rect wins overlap');
  assert.equal(hitTestDocument({ doc: d, x: 60, y: 10 }).target, b);
  assert.ok(bCalls >= 1, 'gBCR was consulted before falling through');
});

test('M581: zero-rect fallthrough stays inert without provider and when _layoutRect is real', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="a"></div>';
  const a = d.getElementById('a');
  a.getBoundingClientRect = () => ({
    x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0,
  });
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }), null, 'no provider: zero stub still never hits');
  // air-vnode _layoutRect is the real geometry entry and must not be overridden by the provider
  d._layoutProvider = () => ({ x: 0, y: 0, width: 50, height: 50 });
  const real = createVirtualDocument();
  real.body.innerHTML = '<div id="a"></div>';
  const ra = real.getElementById('a');
  real._layoutProvider = () => ({ x: 0, y: 0, width: 50, height: 50 });
  assert.equal(hitTestDocument({ doc: real, x: 10, y: 10 }).target, ra, '_layoutRect path unchanged');
  assert.equal(ra.id, 'a');
});

test('M581: pointer/Tab focus changes emit focusout after blur and focusin after focus', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="wrap"><button id="b1">1</button><button id="b2">2</button></div>';
  const wrap = h.d.getElementById('wrap');
  const b1 = h.d.getElementById('b1');
  const b2 = h.d.getElementById('b2');
  h.setRect(wrap, rect(0, 0, 300, 100));
  h.setRect(b1, rect(0, 0, 100, 40));
  h.setRect(b2, rect(120, 0, 100, 40));
  const log = [];
  const record = (label) => (e) => log.push([
    e.type,
    label,
    e.target === b1 ? 'b1' : e.target === b2 ? 'b2' : 'other',
    e.relatedTarget === b1 ? 'b1' : e.relatedTarget === b2 ? 'b2' : null,
    e.bubbles,
    e.cancelable,
    e.eventPhase,
  ]);
  for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
    b1.addEventListener(type, record('b1-node'));
    b2.addEventListener(type, record('b2-node'));
    wrap.addEventListener(type, record('wrap'));
    h.d.addEventListener(type, record('doc'));
  }
  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1005 }));
  assert.deepEqual(log, [
    ['focus', 'b1-node', 'b1', null, false, false, 2],
    ['focusin', 'b1-node', 'b1', null, true, false, 2],
    ['focusin', 'wrap', 'b1', null, true, false, 3],
    ['focusin', 'doc', 'b1', null, true, false, 3],
  ], 'first focus: focus (non-bubbling) then bubbling focusin');

  log.length = 0;
  h.bridge.handleInput(ev('pointerdown', 150, 10, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  h.bridge.handleInput(ev('pointerup', 150, 10, { pointerId: 1, buttons: 0, timeStamp: 2005 }));
  assert.deepEqual(log, [
    ['blur', 'b1-node', 'b1', 'b2', false, false, 2],
    ['focusout', 'b1-node', 'b1', 'b2', true, false, 2],
    ['focusout', 'wrap', 'b1', 'b2', true, false, 3],
    ['focusout', 'doc', 'b1', 'b2', true, false, 3],
    ['focus', 'b2-node', 'b2', 'b1', false, false, 2],
    ['focusin', 'b2-node', 'b2', 'b1', true, false, 2],
    ['focusin', 'wrap', 'b2', 'b1', true, false, 3],
    ['focusin', 'doc', 'b2', 'b1', true, false, 3],
  ], 'switch: blur+focusout (related=b2) then focus+focusin (related=b1)');
  assert.equal(h.d.activeElement, b2);
  assert.equal(b1._hasPseudo('focus'), false);
  assert.equal(b2._hasPseudo('focus'), true);
  h.bridge.dispose();
});

test('M581: focusout handlers cannot block blur-to-body and re-entrant focus is not doubled', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="wrap"><button id="b1">1</button><div id="plain">P</div></div>';
  const b1 = h.d.getElementById('b1');
  const plain = h.d.getElementById('plain');
  h.setRect(h.d.getElementById('wrap'), rect(0, 0, 300, 100));
  h.setRect(b1, rect(0, 0, 100, 40));
  h.setRect(plain, rect(120, 0, 100, 40));
  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1005 }));
  assert.equal(h.d.activeElement, b1);
  const seen = [];
  b1.addEventListener('focusout', (e) => {
    seen.push(['focusout', e.relatedTarget]);
    e.preventDefault();
  });
  b1.addEventListener('blur', (e) => seen.push(['blur', e.relatedTarget]));
  h.bridge.handleInput(ev('pointerdown', 150, 10, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  h.bridge.handleInput(ev('pointerup', 150, 10, { pointerId: 1, buttons: 0, timeStamp: 2005 }));
  assert.equal(h.d.activeElement, h.d.body, 'focusout preventDefault must not keep stale focus');
  assert.deepEqual(seen, [['blur', null], ['focusout', null]], 'blur-to-body carries null relatedTarget');
  assert.equal(b1._hasPseudo('focus'), false);
  h.bridge.dispose();

  // Re-entrant: blur handler already moved focus elsewhere via external
  // node.focus() — the external call adds no pair of its own; the bridge's own
  // focus dispatch completing the b2 focus emits exactly one focusin.
  const h2 = makeHarness();
  h2.d.body.innerHTML = '<button id="b1">1</button><button id="b2">2</button>';
  const rb1 = h2.d.getElementById('b1');
  const rb2 = h2.d.getElementById('b2');
  h2.setRect(rb1, rect(0, 0, 100, 40));
  h2.setRect(rb2, rect(120, 0, 100, 40));
  h2.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
  h2.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1005 }));
  const outs = [];
  const ins = [];
  rb1.addEventListener('focusout', (e) => outs.push(e.relatedTarget));
  rb2.addEventListener('focusin', (e) => ins.push(e.relatedTarget));
  rb1.addEventListener('blur', () => { rb2.focus(); });
  h2.bridge.handleInput(ev('pointerdown', 150, 10, { pointerId: 1, buttons: 1, timeStamp: 2000 }));
  h2.bridge.handleInput(ev('pointerup', 150, 10, { pointerId: 1, buttons: 0, timeStamp: 2005 }));
  assert.equal(outs.length, 1, 'exactly one focusout despite re-entrant external focus');
  assert.equal(outs[0], rb2, 'focusout relatedTarget is the bridge focus target');
  assert.equal(ins.length, 1, 'exactly one focusin (bridge-driven, no double pair from the external focus)');
  assert.equal(ins[0], rb1, 'focusin relatedTarget is the previous focus owner');
  assert.equal(h2.d.activeElement, rb2);
  h2.bridge.dispose();
});

test('M722: external focus()/blur() synthesize bubble pairs with relatedTarget (M581 boundary superseded)', () => {
  const relId = (e) => (e.relatedTarget ? (e.relatedTarget.id || 'body') : null);
  function scene(withWrap) {
    const h = makeHarness();
    h.d.body.innerHTML = withWrap
      ? '<div id="wrap"><button id="b1">1</button><button id="b2">2</button></div>'
      : '<button id="b1">1</button><button id="b2">2</button>';
    const b1 = h.d.getElementById('b1');
    const b2 = h.d.getElementById('b2');
    if (withWrap) h.setRect(h.d.getElementById('wrap'), rect(0, 0, 300, 100));
    h.setRect(b1, rect(0, 0, 100, 40));
    h.setRect(b2, rect(120, 0, 100, 40));
    const log = [];
    for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
      b1.addEventListener(type, (e) => log.push([type, 'b1', relId(e)]));
      b2.addEventListener(type, (e) => log.push([type, 'b2', relId(e)]));
      h.d.addEventListener(type, (e) => log.push([type, 'doc', relId(e)]));
    }
    return { h, b1, b2, log };
  }
  const clickB1 = (h) => {
    h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
    h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1005 }));
  };

  // Fresh bridge: external focus gets focusin pair; external blur gets focusout.
  {
    const { h, b1, log } = scene(false);
    b1.focus();
    b1.blur();
    assert.deepEqual(log, [
      ['focusin', 'b1', null],
      ['focusin', 'doc', null],
      ['focus', 'b1', null],
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['blur', 'b1', null],
    ], 'M722: fresh external focus/blur emit bubbling pairs (was M581 no-pair boundary)');
    h.bridge.dispose();
  }

  // Wrap-ancestor sequence: external switch order blur->focusout->focusin->focus.
  {
    const { h, b1, b2, log } = scene(true);
    const wrap = h.d.getElementById('wrap');
    const wrapLog = [];
    for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
      wrap.addEventListener(type, (e) => wrapLog.push([type, e.target.id, relId(e)]));
    }
    b1.focus();
    log.length = 0; wrapLog.length = 0;
    b2.focus();
    assert.deepEqual(log, [
      ['blur', 'b1', 'b2'],
      ['focusout', 'b1', 'b2'],
      ['focusout', 'doc', 'b2'],
      ['focusin', 'b2', 'b1'],
      ['focusin', 'doc', 'b1'],
      ['focus', 'b2', 'b1'],
    ], 'M722: external switch synthesizes prev blur+focusout then focusin+focus');
    assert.deepEqual(wrapLog, [
      ['focusout', 'b1', 'b2'],
      ['focusin', 'b2', 'b1'],
    ], 'wrap observes only the bubbling pair events');
    h.bridge.dispose();
  }

  // Bridge-focused b1: external blur/focus switch + no-op calls: repeat
  // focus() and stray blur() emit only their (non-bubbling) bodies.
  {
    const { h, b1, b2, log } = scene(false);
    clickB1(h);
    assert.equal(h.d.activeElement, b1);
    log.length = 0;
    b1.blur();
    b2.focus();
    b2.focus();
    b1.blur();
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['blur', 'b1', null],
      ['focusin', 'b2', null],
      ['focusin', 'doc', null],
      ['focus', 'b2', null],
      ['focus', 'b2', null],
      ['blur', 'b1', null],
    ], 'M722: owned blur/focus synthesize pairs; no-op focus/stray blur do not');
    assert.equal(b1._hasPseudo('focus'), false, 'external blur still reconciles :focus pseudo');
    h.bridge.dispose();
  }

  // Ancestor capture stopPropagation registered AFTER bridge creation: the
  // doc observer runs first (registration order at same node), so the pair is
  // synthesized before the block; the body never reaches the target — the
  // documented dangling-pair residual (nothing queued for later input).
  {
    const { h, b1, b2, log } = scene(true);
    const wrap = h.d.getElementById('wrap');
    clickB1(h);
    wrap.addEventListener('blur', (e) => e.stopPropagation(), true);
    log.length = 0;
    b1.blur();
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
    ], 'M722 residual: doc observer synthesizes pair before ancestor block; body swallowed');
    assert.equal(b1._hasPseudo('focus'), false, 'doc capture reconcile still clears :focus');
    b2.focus();
    h.bridge.handleInput(ev('pointermove', 500, 500, { pointerId: 1, timeStamp: 3000 }));
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['focusin', 'b2', null],
      ['focusin', 'doc', null],
      ['focus', 'b2', null],
    ], 'no stale delivery beyond the dangling pair on the unrelated pointermove');
    h.bridge.dispose();
  }

  // Target stopImmediatePropagation: the synthesized pair already dispatched
  // in the capture phase; nothing is queued for later input (P1-2 kept).
  {
    const { h, b1, log } = scene(false);
    clickB1(h);
    b1.addEventListener('blur', (e) => { log.push(['blur-stop', 'b1', null]); e.stopImmediatePropagation(); });
    log.length = 0;
    b1.blur();
    h.bridge.handleInput(ev('pointermove', 500, 500, { pointerId: 1, timeStamp: 3000 }));
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['blur', 'b1', null],
      ['blur-stop', 'b1', null],
    ], 'stopImmediatePropagation leaves no queued pair for later input');
    h.bridge.dispose();
  }
});

test('M581: external focus()/blur() boundary - no synthesized pairs, no phantom, no stale late delivery', () => {
  const relId = (e) => (e.relatedTarget ? (e.relatedTarget.id || 'body') : null);
  function scene(withWrap) {
    const h = makeHarness();
    h.d.body.innerHTML = withWrap
      ? '<div id="wrap"><button id="b1">1</button><button id="b2">2</button></div>'
      : '<button id="b1">1</button><button id="b2">2</button>';
    const b1 = h.d.getElementById('b1');
    const b2 = h.d.getElementById('b2');
    if (withWrap) h.setRect(h.d.getElementById('wrap'), rect(0, 0, 300, 100));
    h.setRect(b1, rect(0, 0, 100, 40));
    h.setRect(b2, rect(120, 0, 100, 40));
    const log = [];
    for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
      b1.addEventListener(type, (e) => log.push([type, 'b1', relId(e)]));
      b2.addEventListener(type, (e) => log.push([type, 'b2', relId(e)]));
      h.d.addEventListener(type, (e) => log.push([type, 'doc', relId(e)]));
    }
    return { h, b1, b2, log };
  }
  const clickB1 = (h) => {
    h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, buttons: 1, timeStamp: 1000 }));
    h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, timeStamp: 1005 }));
  };

  // Fresh bridge (M722 supersedes the old no-pair boundary; see M722 test above).
  {
    const { h, b1, log } = scene(false);
    b1.focus();
    b1.blur();
    assert.deepEqual(log, [
      ['focusin', 'b1', null],
      ['focusin', 'doc', null],
      ['focus', 'b1', null],
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['blur', 'b1', null],
    ], 'M722: fresh external focus/blur emit bubbling pairs');
    h.bridge.dispose();
  }

  // Bridge-focused b1: external blur/focus switch + no-op calls (M722 pairs).
  {
    const { h, b1, b2, log } = scene(false);
    clickB1(h);
    assert.equal(h.d.activeElement, b1);
    log.length = 0;
    b1.blur();
    b2.focus();
    b2.focus();
    b1.blur();
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['blur', 'b1', null],
      ['focusin', 'b2', null],
      ['focusin', 'doc', null],
      ['focus', 'b2', null],
      ['focus', 'b2', null],
      ['blur', 'b1', null],
    ], 'M722: owned blur/focus synthesize pairs; no-op calls do not');
    assert.equal(b1._hasPseudo('focus'), false, 'external blur still reconciles :focus pseudo');
    h.bridge.dispose();
  }

  // Ancestor capture stopPropagation after bridge creation (M722 residual:
  // pair synthesized by the doc observer before the block; body swallowed;
  // nothing queued for later input — P1-2 regression kept).
  {
    const { h, b1, b2, log } = scene(true);
    const wrap = h.d.getElementById('wrap');
    clickB1(h);
    wrap.addEventListener('blur', (e) => e.stopPropagation(), true);
    log.length = 0;
    b1.blur();
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
    ], 'M722 residual: pair synthesized before ancestor block; body swallowed');
    assert.equal(b1._hasPseudo('focus'), false, 'doc capture reconcile still clears :focus');
    b2.focus();
    h.bridge.handleInput(ev('pointermove', 500, 500, { pointerId: 1, timeStamp: 3000 }));
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['focusin', 'b2', null],
      ['focusin', 'doc', null],
      ['focus', 'b2', null],
    ], 'no stale focusout delivered on the unrelated pointermove');
    h.bridge.dispose();
  }

  // Target stopImmediatePropagation on external blur (M722: the synthesized
  // pair already dispatched during capture; nothing queued for later input).
  {
    const { h, b1, log } = scene(false);
    clickB1(h);
    b1.addEventListener('blur', (e) => { log.push(['blur-stop', 'b1', null]); e.stopImmediatePropagation(); });
    log.length = 0;
    b1.blur();
    h.bridge.handleInput(ev('pointermove', 500, 500, { pointerId: 1, timeStamp: 3000 }));
    assert.deepEqual(log, [
      ['focusout', 'b1', null],
      ['focusout', 'doc', null],
      ['blur', 'b1', null],
      ['blur-stop', 'b1', null],
    ], 'stopImmediatePropagation leaves no queued pair for later input');
    h.bridge.dispose();
  }
});

test('M581: hitTestDocument reads function-form doc._transformSideTables; explicit null means no override', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="rec"></div>';
  const node = s.d.getElementById('rec');
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 0);
  node.styleRecord = rec;
  s.set(node, 0, 0, 40, 40);
  s.d._transformSideTables = () => ({ transforms: [[1, 0, 0, 1, 60, 0]] });
  assert.equal(s.hit(80, 20).target, node, 'function-form doc tables translate direct hitTestDocument hits');
  assert.equal(s.hit(20, 20), null, 'original position misses under doc tables');
  assert.equal(s.hit(80, 20, { sideTables: null }).target, node, 'explicit sideTables:null is no-override, doc fallback applies');
  assert.equal(s.hit(80, 20, { getSideTables: () => null }).target, node, 'getSideTables returning null is no-override, doc fallback applies');
  s.d._transformSideTables = () => { throw new Error('tables'); };
  assert.equal(s.hit(20, 20).target, node, 'throwing doc provider isolated, plain hit preserved');
  assert.equal(s.hit(80, 20), null);
});

test('M581: perf guard - 1200 sibling hit tests stay linear (no quadratic blowup)', () => {
  const s = hitScene();
  const parts = [];
  for (let i = 0; i < 1200; i += 1) parts.push(`<div id="n${i}"></div>`);
  s.d.body.innerHTML = parts.join('');
  for (let i = 0; i < 1200; i += 1) {
    s.set(s.d.getElementById(`n${i}`), i * 10, 0, 10, 10);
  }
  let last = null;
  const started = Date.now();
  for (let i = 0; i < 1200; i += 1) {
    last = s.hit(i * 10 + 5, 5);
  }
  const elapsed = Date.now() - started;
  assert.equal(last.target.id, 'n1199');
  assert.ok(elapsed < 5000, `1200 hit tests over 1200 siblings took ${elapsed}ms (quadratic suspected)`);
});

test('M581: edge inputs - null/undefined/empty/duplicate/mixed side-table and layout shapes', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="a"></div>';
  const a = s.d.getElementById('a');
  s.set(a, 0, 0, 50, 50);
  s.d._transformSideTables = null;
  assert.equal(s.hit(10, 10).target, a, 'null doc tables ignored');
  s.d._transformSideTables = undefined;
  assert.equal(s.hit(10, 10).target, a, 'undefined doc tables ignored');
  s.d._transformSideTables = {};
  assert.equal(s.hit(10, 10, { sideTables: { transforms: [] } }).target, a, 'empty explicit tables keep plain hit');
  assert.equal(s.hit(10, 10, { sideTables: 42 }).target, a, 'non-object explicit tables ignored, doc fallback inert');
  assert.equal(s.hit(10, 10, { sideTables: () => null }).target, a);
  assert.equal(s.hit(10, 10, { getSideTables: () => { throw new Error('tables'); } }).target, a, 'throwing provider isolated');
  assert.equal(s.hit(null, 10), null);
  assert.equal(s.hit(10, undefined), null);
  assert.equal(hitTestDocument({ doc: s.d, x: '10', y: 10 }), null, 'string coordinates rejected');
  // duplicate dispose is idempotent
  const bridge = createAirInputBridge({ doc: s.d, getLayoutOf: (n) => s.layout.get(n) || null });
  assert.equal(bridge.dispose(), true);
  assert.equal(bridge.dispose(), false, 'second dispose is a no-op');
  assert.equal(bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 1 })), false, 'disposed bridge refuses input');
});
