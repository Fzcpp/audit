/**
 * M743 (from M730 fruit B5): hover/focus-visible states have no AIR-visible delta.
 * air-input already set the :hover/:focus-visible pseudos (dirty PSEUDO_CLASS) and the
 * style cascade re-resolves them on demand, but two deltas were missing:
 *  - hover boundary events (pointerover/out/enter/leave + mouse equivalents) were
 *    never dispatched, so listeners reacting to them (and any style path consuming
 *    them) saw nothing while the pseudo toggled;
 *  - :focus-visible never matched when the resolution path had not been warmed by a
 *    prior input (matches() fell back to activeElement-only), and the pseudo itself
 *    could be set before the style side table knew the state.
 * This file pins: boundary sequence + relatedTarget + bubbles, enter/leave tree
 * order, pseudo-before-events ordering, capture-retained hover without spurious
 * boundary churn, touch suppression, explicit-mouse-channel boundaries,
 * disconnect cleanup leaves, and the focus-visible matches() contract.
 * R1 (round-1 review P2-1/P2-2): the synthesized mouse boundary family honors the
 * compatMouse opt-out and the per-press compatSuppressed latch (pointerdown
 * preventDefault) like dispatchCompatMouse does; explicit-mouse channel stays
 * direct dispatch; mouse boundary events carry no pointerId/pointerType.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const BOUNDARY = ['pointerout', 'mouseout', 'pointerleave', 'mouseleave', 'pointerenter', 'mouseenter', 'pointerover', 'mouseover'];

function rectMap(entries) {
  const map = new Map(entries);
  return (node) => map.get(node) || null;
}
function rect(x, y, w, h) { return { x, y, width: w, height: h }; }

function scene(html, rectsFor, bridgeOptions = {}) {
  const d = createVirtualDocument(null);
  d.body.innerHTML = html;
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: rectsFor(d), ...bridgeOptions });
  return { d, bridge };
}

function labelOf(el) { return el.id || el.tagName || 'doc'; }
function collectBoundary(els, log) {
  for (const el of els) {
    for (const t of BOUNDARY) {
      el.addEventListener(t, (e) => log.push([t, labelOf(el), relId(e), e.bubbles]));
    }
  }
}
function relId(e) { return e.relatedTarget ? labelOf(e.relatedTarget) : null; }
function pm(x, y, extra = {}) { return { type: 'pointermove', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: 1000, ...extra }; }

test('M743 H1: entering an element dispatches enter/over (both families) after the :hover pseudo lands, before the main event', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const c = d.getElementById('c'); const b1 = d.getElementById('b1');
  const log = [];
  collectBoundary([b1, c, d.body], log);
  b1.addEventListener('pointermove', () => log.push(['pointermove', 'b1', null, true]));
  bridge.handleInput(pm(20, 10));
  // enters run top-down (body..b1), overs bubble (target first, then ancestors).
  // over/out bubble per event type: pointerover bubbles fully (b1->c->BODY)
  // before mouseover is dispatched (and bubbles the same way).
  assert.deepEqual(log, [
    ['pointerenter', 'BODY', null, false],
    ['mouseenter', 'BODY', null, false],
    ['pointerenter', 'c', null, false],
    ['mouseenter', 'c', null, false],
    ['pointerenter', 'b1', null, false],
    ['mouseenter', 'b1', null, false],
    ['pointerover', 'b1', null, true],
    ['pointerover', 'c', null, true],
    ['pointerover', 'BODY', null, true],
    ['mouseover', 'b1', null, true],
    ['mouseover', 'c', null, true],
    ['mouseover', 'BODY', null, true],
    ['pointermove', 'b1', null, true],
  ]);
  assert.equal(b1._hasPseudo('hover'), true);
  // pseudo already applied when enter handlers run (recorded separately above via _hasPseudo after the fact;
  // the dedicated ordering test H4 pins handler-time state).
});

test('M743 H2: sibling move fires out/leave/enter/over with relatedTarget; same-target move is silent', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const c = d.getElementById('c'); const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2, c], log);
  bridge.handleInput(pm(20, 10));
  log.length = 0;
  bridge.handleInput(pm(22, 12));
  assert.deepEqual(log, [], 'same-target move dispatches no boundary events');
  bridge.handleInput(pm(120, 10));
  // out bubbles per type (b1->c) before leaves; overs bubble per type (b2->c).
  assert.deepEqual(log, [
    ['pointerout', 'b1', 'b2', true], ['pointerout', 'c', 'b2', true],
    ['mouseout', 'b1', 'b2', true], ['mouseout', 'c', 'b2', true],
    ['pointerleave', 'b1', 'b2', false], ['mouseleave', 'b1', 'b2', false],
    ['pointerenter', 'b2', 'b1', false], ['mouseenter', 'b2', 'b1', false],
    ['pointerover', 'b2', 'b1', true], ['pointerover', 'c', 'b1', true],
    ['mouseover', 'b2', 'b1', true], ['mouseover', 'c', 'b1', true],
  ]);
  assert.equal(b1._hasPseudo('hover'), false);
  assert.equal(b2._hasPseudo('hover'), true);
  assert.equal(c._hasPseudo('hover'), true);
});

test('M743 H3: leaving the document fires out/leave with null relatedTarget and clears the pseudo', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const c = d.getElementById('c'); const b1 = d.getElementById('b1');
  const log = [];
  collectBoundary([b1, c], log);
  bridge.handleInput(pm(20, 10));
  log.length = 0;
  bridge.handleInput(pm(900, 300));
  assert.deepEqual(log, [
    ['pointerout', 'b1', null, true], ['pointerout', 'c', null, true],
    ['mouseout', 'b1', null, true], ['mouseout', 'c', null, true],
    ['pointerleave', 'b1', null, false], ['mouseleave', 'b1', null, false],
    ['pointerleave', 'c', null, false], ['mouseleave', 'c', null, false],
  ]);
  assert.equal(b1._hasPseudo('hover'), false);
  assert.equal(bridge.getState().hovered, null);
});

test('M743 H4: handlers observe the settled :hover pseudo (enter sees hover=true, leave sees hover=false)', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const seen = [];
  b1.addEventListener('pointerenter', () => seen.push(['enter-b1', b1._hasPseudo('hover'), b1.matches(':hover')]));
  b1.addEventListener('pointerleave', () => seen.push(['leave-b1', b1._hasPseudo('hover'), b1.matches(':hover')]));
  b2.addEventListener('pointerenter', () => seen.push(['enter-b2', b2._hasPseudo('hover'), b2.matches(':hover')]));
  bridge.handleInput(pm(20, 10));
  bridge.handleInput(pm(120, 10));
  assert.deepEqual(seen, [
    ['enter-b1', true, true],
    ['leave-b1', false, false],
    ['enter-b2', true, true],
  ]);
});

test('M743 H5: pointer capture retains hover and suppresses boundary churn until release recomputes', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2], log);
  bridge.handleInput({ type: 'pointerdown', x: 20, y: 10, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
  const afterDown = log.length;
  assert.ok(afterDown > 0, 'pointerdown into b1 lands hover enters');
  bridge.setPointerCapture(1, b1);
  log.length = 0;
  bridge.handleInput(pm(120, 10));
  assert.deepEqual(log, [], 'captured move over b2 dispatches no boundary events');
  assert.equal(bridge.getState().hovered, b1);
  bridge.handleInput({ type: 'pointerup', x: 120, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1010 });
  assert.ok(log.some(([t, id]) => t === 'pointerleave' && id === 'b1'), 'release recomputes hover to b2 with leaves');
  assert.equal(bridge.getState().hovered, b2);
});

test('M743 H6: touch presses never dispatch hover boundary events but still set the :hover pseudo', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collectBoundary([b1, d.getElementById('c')], log);
  bridge.handleInput({ type: 'touchstart', x: 20, y: 10, pointerId: 7, identifier: 7, timeStamp: 1000 });
  assert.deepEqual(log, [], 'touch down dispatches no boundary events');
  assert.equal(b1._hasPseudo('hover'), true, 'touch still paints :hover on the pressed chain');
  bridge.handleInput({ type: 'touchend', x: 20, y: 10, pointerId: 7, identifier: 7, timeStamp: 1010 });
  assert.deepEqual(log, [], 'touch up dispatches no boundary events');
  assert.equal(b1._hasPseudo('hover'), false);
});

test('M743 H7: explicit mouse channel dispatches boundary events once (compat duplicates suppressed)', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collectBoundary([b1], log);
  bridge.handleInput({ type: 'mousemove', x: 20, y: 10, timeStamp: 1000 });
  const enters = log.filter(([t]) => t === 'pointerenter' || t === 'mouseenter');
  assert.equal(enters.length, 2, 'one pointerenter + one mouseenter per ancestor hop');
  assert.equal(b1._hasPseudo('hover'), true);
  assert.equal(b1.matches(':hover'), true);
});

test('M743 H8: disconnect while hovered dispatches leave cleanup', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  }, { platform: { onInput: () => () => {}, getViewport: () => null } });
  const b1 = d.getElementById('b1');
  const log = [];
  collectBoundary([b1], log);
  bridge.handleInput(pm(20, 10));
  log.length = 0;
  assert.equal(bridge.connect(), true);
  assert.equal(bridge.disconnect(), true);
  assert.deepEqual(log, [
    ['pointerout', 'b1', null, true], ['mouseout', 'b1', null, true],
    ['pointerleave', 'b1', null, false], ['mouseleave', 'b1', null, false],
  ]);
  assert.equal(b1._hasPseudo('hover'), false);
});

test('M743 F1: keyboard-focused button matches :focus-visible and :focus (delta vs pointer focus)', () => {
  const d = createVirtualDocument(null);
  d.body.innerHTML = '<button id="b1">1</button><button id="b2">2</button>';
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: rectMap([[b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]),
  });
  bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1000 });
  assert.equal(d.activeElement, b1);
  assert.equal(b1.matches(':focus'), true);
  assert.equal(b1.matches(':focus-visible'), true, 'Tab (keyboard modality) is focus-visible');
  assert.equal(b1._hasPseudo('focus-visible'), true);
  assert.equal(b1.matches(':focus-within'), true);
  assert.equal(b2.matches(':focus-visible'), false);
  // pointer press on b2: focus moves; the bridge does not set the ring pseudo
  // (pointer modality on a button). NB: vnode matches() still falls back to
  // activeElement for :focus-visible when no bridge pseudo exists — that
  // fallback is in air-vnode (out of M743 scope; documented in the report).
  bridge.handleInput({ type: 'pointerdown', x: 120, y: 10, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1010 });
  assert.equal(d.activeElement, b2);
  assert.equal(b2.matches(':focus'), true);
  assert.equal(b2._hasPseudo('focus-visible'), false, 'pointer modality: bridge leaves no ring pseudo on a button');
  assert.equal(b1._hasPseudo('focus-visible'), false);
  assert.equal(b1.matches(':focus-visible'), false);
  // Tab back to b1 restores the ring.
  bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1020 });
  assert.equal(d.activeElement, b1);
  assert.equal(b1.matches(':focus-visible'), true, 'Tab ring on b1 again');
  assert.equal(b2.matches(':focus-visible'), false);
});

test('M743 F2: programmatic focus() before any input still matches :focus-visible (initial keyboard latch)', () => {
  const d = createVirtualDocument(null);
  d.body.innerHTML = '<button id="b1">1</button>';
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  assert.equal(b1.matches(':focus-visible'), false, 'not focused yet');
  b1.focus();
  assert.equal(b1._hasPseudo('focus-visible'), true, 'observer synthesized the ring pseudo on focus()');
  assert.equal(b1.matches(':focus-visible'), true);
  assert.equal(b1.matches(':focus'), true);
  assert.equal(b1.matches(':focus-within'), true);
  b1.blur();
  assert.equal(b1.matches(':focus-visible'), false, 'blur clears the ring');
  assert.equal(b1._hasPseudo('focus-visible'), false);
  // bridge still usable after external churn:
  assert.equal(bridge.getState().disposed, false);
});

test('M743 R1: compatMouse:false suppresses the synthesized mouse boundary family on the pointer channel, pointer family and explicit-mouse direct dispatch unaffected', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  }, { compatMouse: false });
  const c = d.getElementById('c'); const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2, c], log);
  bridge.handleInput(pm(20, 10));
  // pointer-enter/over fire; the synthesized mouse family does not (opt-out honored).
  assert.ok(log.some(([t, id]) => t === 'pointerenter' && id === 'b1'), 'pointerenter still dispatches');
  assert.equal(log.filter(([t]) => t.startsWith('mouse')).length, 0, 'no synthesized mouse boundary events with compatMouse:false');
  assert.equal(bridge.getState().stats.compatMouse, 0);
  log.length = 0;
  bridge.handleInput(pm(120, 10));
  assert.deepEqual(log.filter(([t]) => t.startsWith('mouse')), [], 'pointer-channel move stays mouse-family-free');
  assert.ok(log.some(([t, id]) => t === 'pointerenter' && id === 'b2'), 'pointer boundaries still fire on sibling move');
  // explicit mouse channel is direct dispatch: boundaries fire in both families
  // even with compatMouse:false (the flag gates only synthesized events).
  log.length = 0;
  bridge.handleInput({ type: 'mousemove', x: 20, y: 10, timeStamp: 1010 });
  const types = [...new Set(log.map(([t]) => t))].sort();
  assert.deepEqual(types, ['mouseenter', 'mouseleave', 'mouseout', 'mouseover', 'pointerenter', 'pointerleave', 'pointerout', 'pointerover'],
    'explicit mouse input dispatches both boundary families regardless of compatMouse');
});

test('M743 R1-suppressed: preventDefault-ed pointerdown latches compatSuppressed — move/up boundaries skip the mouse family, pointer family intact', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2], log);
  // pointerdown on b1 with preventDefault → compatSuppressed latch set for this press.
  b1.addEventListener('pointerdown', (e) => e.preventDefault());
  bridge.handleInput({ type: 'pointerdown', x: 20, y: 10, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
  assert.equal(bridge.getState().stats.compatMouse, 0, 'mousedown synthesis suppressed');
  // down-time boundaries were already dispatched before the latch could exist
  // (main event not yet dispatched) — both families present, pointer intact.
  assert.ok(log.some(([t, id]) => t === 'mouseenter' && id === 'b1'), 'down boundary precedes the latch (unavoidable, pre-main-event sync)');
  assert.ok(log.some(([t, id]) => t === 'pointerenter' && id === 'b1'));
  log.length = 0;
  bridge.handleInput(pm(120, 10));
  assert.equal(log.filter(([t]) => t.startsWith('mouse')).length, 0, 'move boundaries skip mouse family while suppressed');
  assert.ok(log.some(([t, id]) => t === 'pointerenter' && id === 'b2'), 'pointer boundaries keep firing while suppressed');
  assert.equal(bridge.getState().stats.compatMouse, 0, 'mousemove synthesis suppressed too');
  assert.equal(b2._hasPseudo('hover'), true);
  // up also respects the latch (press record is pre-read before deletion).
  log.length = 0;
  bridge.handleInput({ type: 'pointerup', x: 120, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1010 });
  assert.equal(log.filter(([t]) => t.startsWith('mouse')).length, 0, 'up boundaries skip mouse family while suppressed');
  assert.equal(bridge.getState().stats.compatMouse, 0, 'mouseup synthesis suppressed');
  // latch is per-press: a fresh pointermove after up synthesizes mouse boundaries again.
  log.length = 0;
  bridge.handleInput(pm(20, 10));
  assert.ok(log.some(([t, id]) => t === 'mouseenter' && id === 'b1'), 'next press-free move synthesizes mouse boundaries again');
  assert.ok(bridge.getState().stats.compatMouse > 0, 'compat mousemove resumes');
});

test('M743 R1-pen-fields: mouse boundary events carry no pointerId/pointerType; pointer events keep them', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1');
  const seen = [];
  for (const t of ['pointerenter', 'mouseenter', 'pointerover', 'mouseover']) {
    b1.addEventListener(t, (e) => seen.push([t, e.pointerId, e.pointerType]));
  }
  bridge.handleInput(pm(20, 10, { pointerId: 9, pointerType: 'pen' }));
  assert.deepEqual(seen, [
    ['pointerenter', 9, 'pen'],
    ['mouseenter', undefined, undefined],
    ['pointerover', 9, 'pen'],
    ['mouseover', undefined, undefined],
  ]);
});

test('M743 F3: matches() for :hover/:focus-visible does not depend on dispatch path warm-up', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1');
  assert.equal(b1.matches(':hover'), false);
  bridge.handleInput({ type: 'mousemove', x: 20, y: 10, timeStamp: 1000 });
  assert.equal(b1.matches(':hover'), true);
  assert.equal(b1.matches(':focus-visible'), false, 'hover does not imply focus-visible');
  bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1010 });
  assert.equal(d.activeElement, b1);
  assert.equal(b1.matches(':focus-visible'), true);
  assert.equal(b1.matches(':hover'), true, 'hover chain survives keyboard focus');
});
