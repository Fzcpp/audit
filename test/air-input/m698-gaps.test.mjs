/**
 * M698 air-input focus-visible modality for programmatic focus (M687 G1) and
 * Blink-aligned modality edges: document-level latch (initial keyboard; plain
 * keydown incl. Shift sets keyboard and promotes the focused element before
 * dispatch; mouse/pointer focus of a focusable control sets pointer; moves,
 * wheel, background presses, Ctrl/Alt/Meta chords and keyup never change it),
 * always-on capture observer synthesizing :focus-visible / :focus-within for
 * external node.focus()/blur(), and the Chrome text-like control set.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function scene(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  return d;
}

function rect(x, y, w, h) { return { x, y, width: w, height: h }; }
function pseudos(el) { return el && el._pseudo ? [...el._pseudo].sort() : []; }
function hasRing(el) { return pseudos(el).includes('focus-visible'); }
function key(b, k, t, extra = {}) { return b.handleInput({ type: 'keydown', key: k, timeStamp: t, ...extra }); }
function keyup(b, k, t, extra = {}) { return b.handleInput({ type: 'keyup', key: k, timeStamp: t, ...extra }); }
function pressAt(b, x, y, t) {
  return b.handleInput({ type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: t });
}
function releaseAt(b, x, y, t) {
  return b.handleInput({ type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: t });
}
function move(b, x, y, t) {
  return b.handleInput({ type: 'pointermove', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: t });
}
function wheel(b, x, y, t) {
  return b.handleInput({ type: 'wheel', x, y, deltaX: 0, deltaY: 50, deltaMode: 0, timeStamp: t });
}

// --- K1: fresh bridge + programmatic focus() under initial keyboard latch ---

test('M698 K1: fresh bridge programmatic focus() shows :focus-visible and :focus-within under the initial latch', () => {
  const d = scene('<div id="w"><button id="b">b</button></div>');
  const w = d.getElementById('w');
  const b = d.getElementById('b');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b.focus();
  assert.equal(d.activeElement, b);
  assert.ok(hasRing(b), 'programmatic focus synthesizes the ring without prior bridge input');
  assert.ok(pseudos(w).includes('focus-within'), 'focus-within chain synthesized too');
  b.blur();
  assert.equal(hasRing(b), false, 'external blur clears the synthesized ring immediately');
  assert.equal(pseudos(w).includes('focus-within'), false, 'within chain cleared on blur');
  bridge.dispose();
});

// --- K2: mouse focus on a focusable control enters pointer modality ---

test('M698 K2: mouse-focusing a button enters pointer modality; later programmatic focus shows no ring', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  assert.ok(hasRing(b1), 'keyboard ring on b1');
  pressAt(bridge, 10, 60, 2000);
  assert.equal(d.activeElement, b2);
  assert.equal(hasRing(b2), false, 'pointer focus on a button has no ring');
  assert.equal(hasRing(b1), false, 'previous keyboard ring cleared');
  b1.focus();
  assert.equal(d.activeElement, b1);
  assert.equal(hasRing(b1), false, 'programmatic focus under pointer latch has no ring');
  assert.equal(pseudos(b2).includes('focus-visible'), false, 'drift cleared the stale ring');
  releaseAt(bridge, 10, 60, 2010);
  bridge.dispose();
});

// --- K3: text-like controls keep the ring under pointer modality ---

test('M698 K3: programmatic focus on text-like controls keeps the ring under pointer modality', () => {
  const d = scene('<button id="b">b</button><input id="t" type="text"><div id="ce" contenteditable="true">x</div>');
  const b = d.getElementById('b');
  const t = d.getElementById('t');
  const ce = d.getElementById('ce');
  const layout = new Map([[b, rect(0, 0, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  pressAt(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, b);
  assert.equal(hasRing(b), false);
  t.focus();
  assert.equal(d.activeElement, t);
  assert.ok(hasRing(t), 'text input ring under pointer modality');
  assert.equal(hasRing(b), false);
  ce.focus();
  assert.ok(hasRing(ce), 'contenteditable ring under pointer modality');
  assert.equal(hasRing(t), false, 'previous text ring cleared on drift');
  b.focus();
  assert.equal(hasRing(b), false, 'button still ringless under pointer modality');
  assert.equal(hasRing(ce), false);
  bridge.dispose();
});

// --- K4: qualifying keydown restores keyboard latch and promotes external focus ---

test('M698 K4: plain keydown restores keyboard modality and promotes an externally focused element before dispatch', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  pressAt(bridge, 10, 60, 1000);
  assert.equal(d.activeElement, b2);
  assert.equal(hasRing(b2), false);
  b1.focus();
  assert.equal(hasRing(b1), false, 'pointer latch applies to external focus too');
  let ringDuringKeydown = null;
  b1.addEventListener('keydown', () => { ringDuringKeydown = hasRing(b1); });
  key(bridge, 'a', 3000);
  assert.equal(ringDuringKeydown, true, 'promotion happens before keydown listeners run');
  assert.ok(hasRing(b1), 'keydown promoted the externally focused button');
  releaseAt(bridge, 10, 60, 1010);
  bridge.dispose();
});

// --- K5: external blur clears synthesized ring; :focus-visible matching follows ---

test('M698 K5: external blur clears the synthesized ring and matches(:focus-visible) follows', () => {
  const d = scene('<button id="b">b</button>');
  const b = d.getElementById('b');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b.focus();
  assert.ok(hasRing(b));
  assert.equal(b.matches(':focus-visible'), true);
  b.blur();
  assert.equal(hasRing(b), false, 'ring cleared on blur');
  assert.equal(b.matches(':focus-visible'), false);
  b.focus();
  assert.ok(hasRing(b), 're-focus re-synthesizes');
  assert.equal(b.matches(':focus-visible'), true);
  bridge.dispose();
});

// --- K6: dispose clears externally synthesized rings and detaches the observer ---

test('M698 K6: dispose clears rings synthesized for external focus and detaches the observer', () => {
  const d = scene('<button id="b">b</button><button id="b2">2</button>');
  const b = d.getElementById('b');
  const b2 = d.getElementById('b2');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b.focus();
  assert.ok(hasRing(b));
  bridge.dispose();
  assert.equal(hasRing(b), false, 'dispose cleared the ring');
  b2.focus();
  assert.ok(hasRing(b2), 'M842: after dispose bare focus() still gets the ring from the vnode; bridge modality suppression no longer applies');
  bridge.dispose();
});

// --- K7: pointer/mouse move (hover) never changes modality ---

test('M698 K7: pointermove/mousemove never reset keyboard or pointer modality', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  assert.ok(hasRing(b1));
  move(bridge, 10, 60, 2000);
  bridge.handleInput({ type: 'mousemove', x: 20, y: 65, timeStamp: 2005 });
  b2.focus();
  assert.ok(hasRing(b2), 'hover did not reset keyboard modality');
  assert.equal(hasRing(b1), false);
  pressAt(bridge, 10, 10, 3000);
  assert.equal(d.activeElement, b1);
  assert.equal(hasRing(b1), false, 'pointer focus on button ringless');
  move(bridge, 10, 60, 3100);
  b2.focus();
  assert.equal(hasRing(b2), false, 'hover did not reset pointer modality');
  assert.equal(hasRing(b1), false);
  releaseAt(bridge, 10, 10, 3010);
  bridge.dispose();
});

// --- K8: wheel never changes modality ---

test('M698 K8: wheel leaves keyboard and pointer modality unchanged', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  wheel(bridge, 500, 500, 2000);
  b2.focus();
  assert.ok(hasRing(b2), 'wheel did not reset keyboard modality');
  pressAt(bridge, 10, 10, 3000);
  assert.equal(d.activeElement, b1);
  assert.equal(hasRing(b1), false);
  wheel(bridge, 500, 500, 3100);
  b2.focus();
  assert.equal(hasRing(b2), false, 'wheel did not reset pointer modality');
  releaseAt(bridge, 10, 10, 3010);
  bridge.dispose();
});

// --- K9: Ctrl/Alt/Meta chords do not toggle modality; Shift does ---

test('M698 K9: Ctrl/Alt/Meta keydown keeps pointer modality; Shift keydown promotes', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  pressAt(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, b1);
  b2.focus();
  assert.equal(hasRing(b2), false);
  const combos = [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }];
  for (const [i, combo] of combos.entries()) {
    key(bridge, 'a', 1100 + i, combo);
    assert.equal(hasRing(b2), false, `no ring promotion for ${JSON.stringify(combo)}`);
    b1.focus();
    assert.equal(hasRing(b1), false, `pointer latch kept for ${JSON.stringify(combo)}`);
    b2.focus();
  }
  key(bridge, 'Shift', 1300);
  assert.ok(hasRing(b2), 'plain Shift keydown promotes keyboard modality');
  assert.equal(d.activeElement, b2);
  releaseAt(bridge, 10, 10, 1010);
  bridge.dispose();
});

// --- K10: keyup never changes modality ---

test('M698 K10: keyup alone does not restore keyboard modality', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  pressAt(bridge, 10, 10, 1000);
  keyup(bridge, 'a', 1100);
  assert.equal(hasRing(b1), false);
  keyup(bridge, 'Shift', 1200);
  assert.equal(hasRing(b1), false);
  b2.focus();
  assert.equal(hasRing(b2), false, 'keyup did not flip pointer latch to keyboard');
  releaseAt(bridge, 10, 10, 1010);
  bridge.dispose();
});

// --- K11: background press blurs but preserves the current latch ---

test('M698 K11: pointer press on non-focusable background blurs but preserves the current latch', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  assert.ok(hasRing(b1));
  pressAt(bridge, 500, 500, 2000);
  assert.equal(d.activeElement, d.body, 'background press blurs the active element');
  assert.equal(hasRing(b1), false);
  b2.focus();
  assert.ok(hasRing(b2), 'keyboard latch preserved across background press');
  pressAt(bridge, 10, 10, 3000);
  assert.equal(d.activeElement, b1);
  assert.equal(hasRing(b1), false);
  pressAt(bridge, 500, 500, 3100);
  assert.equal(d.activeElement, d.body);
  b2.focus();
  assert.equal(hasRing(b2), false, 'pointer latch preserved across background press');
  releaseAt(bridge, 500, 500, 3110);
  bridge.dispose();
});

// --- K12: Chrome text-like control classification under pointer modality ---

test('M698 K12: programmatic focus under pointer modality follows Chrome text-like classification', () => {
  const html = '<button id="seed">seed</button>'
    + '<input id="text" type="text"><input id="num" type="number"><input id="date" type="date">'
    + '<input id="search" type="search"><input id="email" type="email"><input id="pass" type="password">'
    + '<textarea id="ta"></textarea><select id="sel"><option>a</option></select>'
    + '<div id="ce" contenteditable="true">x</div><div id="cef" contenteditable="false">y</div>'
    + '<input id="cb" type="checkbox"><input id="radio" type="radio"><input id="range" type="range">'
    + '<input id="color" type="color"><input id="file" type="file"><input id="btn" type="button">'
    + '<input id="submit" type="submit"><input id="reset" type="reset"><input id="image" type="image">'
    + '<button id="b">b</button><a id="link" href="#x">a</a><div id="dv" tabindex="0">d</div>';
  const d = scene(html);
  const seed = d.getElementById('seed');
  const layout = new Map([[seed, rect(0, 0, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  pressAt(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, seed);
  assert.equal(hasRing(seed), false, 'pointer modality established');
  const ringIds = ['text', 'num', 'date', 'search', 'email', 'pass', 'ta', 'sel', 'ce'];
  const noRingIds = ['cef', 'cb', 'radio', 'range', 'color', 'file', 'btn', 'submit', 'reset', 'image', 'b', 'link', 'dv'];
  let prevRingEl = null;
  for (const id of ringIds) {
    const el = d.getElementById(id);
    el.focus();
    assert.ok(hasRing(el), `${id} is text-like and keeps the ring`);
    if (prevRingEl) assert.equal(hasRing(prevRingEl), false, `stale ring cleared leaving #${prevRingEl.id}`);
    prevRingEl = el;
  }
  for (const id of noRingIds) {
    const el = d.getElementById(id);
    el.focus();
    assert.equal(hasRing(el), false, `${id} is not text-like and has no ring under pointer modality`);
    assert.equal(hasRing(prevRingEl), false, `previous ring cleared before #${id}`);
    prevRingEl = el;
  }
  releaseAt(bridge, 10, 10, 1010);
  bridge.dispose();
});

// --- K13: initial keyboard latch shows the ring for non-text controls too ---

test('M698 K13: initial keyboard latch shows rings for non-text controls on programmatic focus', () => {
  const d = scene('<input id="cb" type="checkbox"><input id="range" type="range"><button id="b">b</button>');
  const cb = d.getElementById('cb');
  const range = d.getElementById('range');
  const b = d.getElementById('b');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  cb.focus();
  assert.ok(hasRing(cb), 'checkbox gets ring under keyboard latch');
  range.focus();
  assert.ok(hasRing(range), 'range gets ring under keyboard latch');
  assert.equal(hasRing(cb), false);
  b.focus();
  assert.ok(hasRing(b), 'button gets ring under keyboard latch');
  bridge.dispose();
});
