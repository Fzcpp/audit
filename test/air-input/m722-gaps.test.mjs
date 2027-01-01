/**
 * M722 air-input remaining follow-ups from M698/M687:
 * - external programmatic focus()/blur() bubble pairs + relatedTarget (the
 *   old bridge.mjs "已知边界"; detailed M581-boundary supersession lives in
 *   m581-gaps.test.mjs, this file pins orthogonal edges: re-entrant
 *   handlers, detached previous owner, nested external calls, handler
 *   preventDefault on the synthesized (non-cancelable) pairs);
 * - Space activates on keyup only (button/role=button/checkbox/radio);
 *   keydown-preventDefault, focus drift and keyup-preventDefault suppress;
 *   Space never activates links; Enter never toggles checkbox/radio;
 * - details/summary click toggles parent `open` (preventDefault suppresses;
 *   non-first summary and orphan summary unaffected).
 * Browser semantics reference (Chrome): button activation on keyup for
 * Space / keydown for Enter; checkbox toggle on Space keyup; link
 * activation on Enter keydown only; summary activation toggles `open`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function scene(html) {
  const d = createVirtualDocument(null);
  d.body.innerHTML = html;
  return d;
}
function rect(x, y, w, h) { return { x, y, width: w, height: h }; }
function keydown(b, k, t, extra = {}) { return b.handleInput({ type: 'keydown', key: k, timeStamp: t, ...extra }); }
function keyup(b, k, t, extra = {}) { return b.handleInput({ type: 'keyup', key: k, timeStamp: t, ...extra }); }
function pointerClick(b, x, y, t) {
  b.handleInput({ type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: t });
  b.handleInput({ type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: t + 5 });
}
function relId(e) { return e.relatedTarget ? (e.relatedTarget.id || 'body') : null; }

// --- E1: external re-entrant focus inside a blur handler stays ordered ---

test('M722 E1: blur handler already refocused elsewhere -> no stale focusout, final owner tracked', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  const log = [];
  for (const t of ['blur', 'focusout', 'focus', 'focusin']) {
    b1.addEventListener(t, (e) => log.push([t, 'b1', relId(e)]));
    b2.addEventListener(t, (e) => log.push([t, 'b2', relId(e)]));
    d.addEventListener(t, (e) => log.push([t, 'doc', relId(e)]));
  }
  b1.focus();
  log.length = 0;
  b1.addEventListener('blur', () => { b2.focus(); });
  b1.blur();
  // The synthesized focusout for b1 already dispatched during capture (before
  // the re-entrant b2.focus() ran inside the blur body). The outer blur's
  // owner sync reads post-dispatch activeElement (b2), so the nested focus
  // body's relatedTarget resolves to null at capture (nested-sync residual);
  // its focusin pair still fires once. No duplicate focusout, no crash.
  assert.deepEqual(log, [
    ['focusout', 'b1', null],
    ['focusout', 'doc', null],
    ['blur', 'b1', null],
    ['focusin', 'b2', null],
    ['focusin', 'doc', null],
    ['focus', 'b2', null],
  ], 're-entrant external focus inside blur handler keeps a single ordered sequence');
  assert.equal(d.activeElement, b2);
  bridge.dispose();
});

// --- E2: detached previous owner is skipped safely on external switch ---

test('M722 E2: external switch away from a detached previous owner does not throw', () => {
  const d = scene('<div id="w"><button id="b1">1</button><button id="b2">2</button></div>');
  const w = d.getElementById('w');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  assert.equal(d.activeElement, b1);
  w.removeChild(b1);
  const log = [];
  b2.addEventListener('focus', (e) => log.push(['focus', relId(e)]));
  b2.addEventListener('focusin', (e) => log.push(['focusin', relId(e)]));
  assert.doesNotThrow(() => b2.focus());
  assert.equal(d.activeElement, b2);
  assert.deepEqual(log, [
    ['focusin', 'b1'],
    ['focus', 'b1'],
  ], 'detached prev owner still reported as relatedTarget, pair skipped without throw');
  bridge.dispose();
});

// --- E3: synthesized pairs are non-cancelable (preventDefault is inert) ---

test('M722 E3: focusin/focusout handlers cannot cancel the synthesized pair', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  b1.addEventListener('focusout', (e) => e.preventDefault());
  b2.addEventListener('focusin', (e) => e.preventDefault());
  b2.focus();
  assert.equal(d.activeElement, b2, 'focus completed despite pair preventDefault');
  bridge.dispose();
});

// --- K1: Space keyup activation matrix ---

test('M722 K1: Space activates button/role-button/checkbox/radio on keyup only', () => {
  const d = scene('<button id="btn">b</button><div id="rb" role="button" tabindex="0">r</div>'
    + '<input id="cb" type="checkbox"><input id="ra" type="radio" name="g">');
  const btn = d.getElementById('btn');
  const rb = d.getElementById('rb');
  const cb = d.getElementById('cb');
  const ra = d.getElementById('ra');
  const layout = new Map([
    [btn, rect(0, 0, 80, 30)], [rb, rect(90, 0, 80, 30)],
    [cb, rect(180, 0, 80, 30)], [ra, rect(270, 0, 80, 30)],
  ]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  const clicks = [];
  for (const el of [btn, rb, cb, ra]) el.addEventListener('click', () => clicks.push(el.id));

  pointerClick(bridge, 10, 10, 1000);
  clicks.length = 0;
  keydown(bridge, ' ', 1100, { code: 'Space' });
  assert.deepEqual(clicks, [], 'button: no click on Space keydown');
  keyup(bridge, ' ', 1110, { code: 'Space' });
  assert.deepEqual(clicks, ['btn'], 'button: click on Space keyup');

  pointerClick(bridge, 100, 10, 2000);
  clicks.length = 0;
  keydown(bridge, ' ', 2100, { code: 'Space' });
  keyup(bridge, ' ', 2110, { code: 'Space' });
  assert.deepEqual(clicks, ['rb'], 'role=button: click on Space keyup');

  pointerClick(bridge, 190, 10, 3000);
  clicks.length = 0;
  // Pointer click already toggled the checkbox on; Space keyup toggles it off.
  assert.equal(cb.checked, true, 'pointer click toggled checkbox on');
  keydown(bridge, ' ', 3100, { code: 'Space' });
  assert.equal(cb.checked, true, 'checkbox unchanged on Space keydown');
  keyup(bridge, ' ', 3110, { code: 'Space' });
  assert.equal(cb.checked, false, 'checkbox toggled on Space keyup');
  assert.deepEqual(clicks, ['cb']);

  pointerClick(bridge, 280, 10, 4000);
  clicks.length = 0;
  keydown(bridge, ' ', 4100, { code: 'Space' });
  keyup(bridge, ' ', 4110, { code: 'Space' });
  assert.deepEqual(clicks, ['ra'], 'radio: click on Space keyup');
  bridge.dispose();
});

// --- K2: Space suppression paths ---

test('M722 K2: Space keydown-preventDefault, focus drift and keyup-preventDefault suppress activation', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  let clicks = 0;
  b1.addEventListener('click', () => { clicks += 1; });
  b2.addEventListener('click', () => { clicks += 10; });

  b1.focus();
  b1.addEventListener('keydown', (e) => { if (e.key === ' ') e.preventDefault(); }, { once: true });
  keydown(bridge, ' ', 1000, { code: 'Space' });
  keyup(bridge, ' ', 1010, { code: 'Space' });
  assert.equal(clicks, 0, 'keydown preventDefault suppresses Space activation');

  b1.focus();
  keydown(bridge, ' ', 2000, { code: 'Space' });
  b2.focus(); // focus drifts away between down and up
  keyup(bridge, ' ', 2010, { code: 'Space' });
  assert.equal(clicks, 0, 'focus drift between Space down/up suppresses activation');

  b1.focus();
  b1.addEventListener('keyup', (e) => { if (e.key === ' ') e.preventDefault(); }, { once: true });
  keydown(bridge, ' ', 3000, { code: 'Space' });
  keyup(bridge, ' ', 3010, { code: 'Space' });
  assert.equal(clicks, 0, 'keyup preventDefault suppresses Space activation');

  // Repeated keydown must not stack activations: down, down(repeat), up -> one click.
  b1.focus();
  keydown(bridge, ' ', 4000, { code: 'Space' });
  keydown(bridge, ' ', 4005, { code: 'Space', repeat: true });
  keyup(bridge, ' ', 4010, { code: 'Space' });
  assert.equal(clicks, 1, 'repeat keydown does not double-activate');
  bridge.dispose();
});

// --- K3: Enter/Space division of labor ---

test('M722 K3: Enter never toggles checkbox/radio; Space never activates links', () => {
  const d = scene('<input id="cb" type="checkbox"><input id="ra" type="radio" name="g">'
    + '<a id="lk" href="#x">L</a><button id="btn">b</button>');
  const cb = d.getElementById('cb');
  const ra = d.getElementById('ra');
  const lk = d.getElementById('lk');
  const btn = d.getElementById('btn');
  const layout = new Map([
    [cb, rect(0, 0, 60, 30)], [ra, rect(70, 0, 60, 30)],
    [lk, rect(140, 0, 60, 30)], [btn, rect(210, 0, 60, 30)],
  ]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  let cbClicks = 0; let raClicks = 0; let lkClicks = 0; let btnClicks = 0;
  cb.addEventListener('click', () => { cbClicks += 1; });
  ra.addEventListener('click', () => { raClicks += 1; });
  lk.addEventListener('click', () => { lkClicks += 1; });
  btn.addEventListener('click', () => { btnClicks += 1; });

  pointerClick(bridge, 10, 10, 1000);
  assert.equal(cb.checked, true, 'pointer click toggled checkbox on');
  cbClicks = 0;
  keydown(bridge, 'Enter', 1100);
  assert.equal(cb.checked, true, 'Enter does not toggle checkbox');
  assert.equal(cbClicks, 0, 'Enter does not click checkbox');

  pointerClick(bridge, 80, 10, 2000);
  raClicks = 0;
  keydown(bridge, 'Enter', 2100);
  assert.equal(raClicks, 0, 'Enter does not click radio');

  pointerClick(bridge, 150, 10, 3000);
  lkClicks = 0;
  keydown(bridge, ' ', 3100, { code: 'Space' });
  keyup(bridge, ' ', 3110, { code: 'Space' });
  assert.equal(lkClicks, 0, 'Space does not activate link (down or up)');
  keydown(bridge, 'Enter', 3200);
  assert.equal(lkClicks, 1, 'Enter activates link on keydown');

  pointerClick(bridge, 220, 10, 4000);
  btnClicks = 0;
  keydown(bridge, 'Enter', 4100);
  assert.equal(btnClicks, 1, 'Enter still activates button');
  bridge.dispose();
});

// --- D1: summary/details toggle via pointer click ---

test('M722 D1: pointer click on first summary toggles parent details open', () => {
  const d = scene('<details id="det"><summary id="sum">S</summary><p id="body">x</p></details>');
  const det = d.getElementById('det');
  const sum = d.getElementById('sum');
  const layout = new Map([[sum, rect(0, 0, 100, 30)], [det, rect(0, 0, 200, 100)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  assert.equal(det.getAttribute('open'), null);
  pointerClick(bridge, 10, 10, 1000);
  assert.equal(det.getAttribute('open'), '', 'first click opens');
  pointerClick(bridge, 10, 10, 2000);
  assert.equal(det.getAttribute('open'), null, 'second click closes');
  bridge.dispose();
});

// --- D2: summary toggle suppression + non-first/orphan summaries ---

test('M722 D2: click preventDefault suppresses toggle; second and orphan summaries do not toggle', () => {
  const d = scene('<details id="det"><summary id="s1">1</summary><summary id="s2">2</summary></details>'
    + '<summary id="orphan">o</summary>');
  const det = d.getElementById('det');
  const s1 = d.getElementById('s1');
  const s2 = d.getElementById('s2');
  const orphan = d.getElementById('orphan');
  const layout = new Map([
    [s1, rect(0, 0, 100, 30)], [s2, rect(0, 40, 100, 30)],
    [orphan, rect(0, 80, 100, 30)], [det, rect(0, 0, 200, 120)],
  ]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });

  pointerClick(bridge, 10, 50, 1000);
  assert.equal(det.getAttribute('open'), null, 'second summary click does not toggle');

  assert.doesNotThrow(() => pointerClick(bridge, 10, 90, 2000));
  assert.equal(det.getAttribute('open'), null, 'orphan summary click does not toggle');

  s1.addEventListener('click', (e) => e.preventDefault(), { once: true });
  pointerClick(bridge, 10, 10, 3000);
  assert.equal(det.getAttribute('open'), null, 'preventDefault click suppresses toggle');
  pointerClick(bridge, 10, 10, 4000);
  assert.equal(det.getAttribute('open'), '', 'unprevented click toggles');
  bridge.dispose();
});

// --- D3: summary toggle via keyboard (Enter keydown / Space keyup) ---

test('M722 D3: keyboard activation toggles summary (Enter keydown, Space keyup)', () => {
  const d = scene('<details id="det"><summary id="sum">S</summary></details>');
  const det = d.getElementById('det');
  const sum = d.getElementById('sum');
  const layout = new Map([[sum, rect(0, 0, 100, 30)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  sum.focus();
  keydown(bridge, 'Enter', 1000);
  assert.equal(det.getAttribute('open'), '', 'Enter (keydown) opens');
  keydown(bridge, ' ', 2000, { code: 'Space' });
  assert.equal(det.getAttribute('open'), '', 'Space keydown does not toggle yet');
  keyup(bridge, ' ', 2010, { code: 'Space' });
  assert.equal(det.getAttribute('open'), null, 'Space keyup closes');
  bridge.dispose();
});

// --- P1: pinned correct behavior (no code change expected) ---

test('M722 P1: Enter-keydown preventDefault still blocks Tab move (pinned)', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  keydown(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, b1);
  b1.addEventListener('keydown', (e) => { if (e.key === 'Tab') e.preventDefault(); });
  keydown(bridge, 'Tab', 1100);
  assert.equal(d.activeElement, b1, 'prevented Tab keydown does not move focus');
  bridge.dispose();
});
