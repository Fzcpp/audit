import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dispatchEventW3C,
  addEventListenerW3C,
  removeEventListenerW3C,
  createEventTargetNode,
  CAPTURING_PHASE,
  AT_TARGET,
  BUBBLING_PHASE,
} from '../../src/dom-bridge/events.mjs';

function makeChain(tags) {
  const nodes = tags.map((t) => createEventTargetNode(t));
  for (let i = 1; i < nodes.length; i += 1) {
    nodes[i - 1]._children.push(nodes[i]);
    nodes[i].parentElement = nodes[i - 1];
    nodes[i].parentNode = nodes[i - 1];
  }
  return { root: nodes[0], nodes, target: nodes[nodes.length - 1] };
}

test('events: capture -> target -> bubble three phases in exact order with pathNodes root-to-target ordering', () => {
  const { root, nodes, target } = makeChain(['body', 'div', 'section', 'button']);
  const [body, div, section, button] = nodes;
  const log = [];
  const pathNodes = nodes.slice();

  for (const n of [body, div, section, button]) {
    addEventListenerW3C(n, 'click', (e) => log.push(`${n.tagName}:cap:${e.eventPhase}:${e.currentTarget === n}`), { capture: true });
    addEventListenerW3C(n, 'click', (e) => log.push(`${n.tagName}:bub:${e.eventPhase}`), { capture: false });
  }

  const ok = dispatchEventW3C(target, { type: 'click', bubbles: true, cancelable: true }, pathNodes);
  assert.equal(ok, true);
  assert.deepEqual(log, [
    'BODY:cap:1:true',
    'DIV:cap:1:true',
    'SECTION:cap:1:true',
    'BUTTON:cap:2:true',     // AT_TARGET: registration order (capture registered first here)
    'BUTTON:bub:2',          // AT_TARGET: bubble listener after capture per registration order
    'SECTION:bub:3',
    'DIV:bub:3',
    'BODY:bub:3',
  ]);
});

test('events: non-bubbling event still runs ancestor capture and AT_TARGET listeners, skips bubble phase', () => {
  const { nodes, target } = makeChain(['body', 'div', 'input']);
  const [body, div, input] = nodes;
  const log = [];
  addEventListenerW3C(body, 'focus', () => log.push('body-cap'), true);
  addEventListenerW3C(div, 'focus', () => log.push('div-cap'), true);
  addEventListenerW3C(div, 'focus', () => log.push('div-bub'), false);
  addEventListenerW3C(input, 'focus', (e) => log.push(`target-phase-${e.eventPhase}`), false);

  dispatchEventW3C(target, { type: 'focus', bubbles: false });
  assert.deepEqual(log, ['body-cap', 'div-cap', 'target-phase-2']);
});

test('events: stopPropagation blocks subsequent nodes only — remaining listeners on current node still run', () => {
  const { nodes, target } = makeChain(['body', 'div', 'button']);
  const [body, div, button] = nodes;
  const log = [];

  addEventListenerW3C(div, 'click', () => log.push('div-capture'), true);
  addEventListenerW3C(button, 'click', (e) => { log.push('btn-1'); e.stopPropagation(); });
  addEventListenerW3C(button, 'click', () => log.push('btn-2'));
  addEventListenerW3C(button, 'click', () => log.push('btn-3'));
  addEventListenerW3C(div, 'click', () => log.push('div-bubble'));
  addEventListenerW3C(body, 'click', () => log.push('body-bubble'));

  dispatchEventW3C(target, { type: 'click', bubbles: true });
  assert.deepEqual(log, ['div-capture', 'btn-1', 'btn-2', 'btn-3']);
});

test('events: stopImmediatePropagation halts remaining listeners on current node AND all propagation', () => {
  const { nodes, target } = makeChain(['body', 'div', 'button']);
  const [body, div, button] = nodes;
  const log = [];

  addEventListenerW3C(button, 'click', (e) => { log.push('btn-1'); e.stopImmediatePropagation(); });
  addEventListenerW3C(button, 'click', () => log.push('btn-2'));
  addEventListenerW3C(div, 'click', () => log.push('div-bub'));
  addEventListenerW3C(body, 'click', () => log.push('body-bub'));

  dispatchEventW3C(target, { type: 'click', bubbles: true });
  assert.deepEqual(log, ['btn-1']);
});

test('events: once fires once and removes ONLY that record, not same handler registered non-once or other capture', () => {
  const { nodes, target } = makeChain(['div', 'span']);
  const [div, span] = nodes;
  let count = 0;
  const fn = () => { count += 1; };

  addEventListenerW3C(target, 'click', fn, { once: true });
  addEventListenerW3C(target, 'click', fn); // non-once duplicate of same callback/capture: Chrome dedups!
  // Per DOM spec (type, callback, capture) uniqueness: second registration is IGNORED even if once differs.
  assert.equal(target._listeners.get('click').size, 1, 'same (type, handler, capture) must be deduped');

  dispatchEventW3C(target, { type: 'click' });
  assert.equal(count, 1, 'once listener fired and was removed');
  dispatchEventW3C(target, { type: 'click' });
  assert.equal(count, 1, 'not called again');

  // Separate test: non-once first, then once registration dedups too
  count = 0;
  addEventListenerW3C(target, 'pointerdown', fn);
  addEventListenerW3C(target, 'pointerdown', fn, { once: true });
  dispatchEventW3C(target, { type: 'pointerdown' });
  dispatchEventW3C(target, { type: 'pointerdown' });
  assert.equal(count, 2, 'non-once registration stays active');

  // Capture=true and capture=false CAN coexist for the same handler and BOTH fire at AT_TARGET (Chrome/WHATWG DOM spec).
  count = 0;
  addEventListenerW3C(target, 'keyup', fn, true);
  addEventListenerW3C(target, 'keyup', fn, false);
  assert.equal(target._listeners.get('keyup').size, 2);
  dispatchEventW3C(target, { type: 'keyup' });
  assert.equal(count, 2, 'both capture and bubble registrations fire at AT_TARGET');

  // removeEventListener matches capture flag only.
  removeEventListenerW3C(target, 'keyup', fn, true);
  assert.equal(target._listeners.get('keyup').size, 1);
  dispatchEventW3C(target, { type: 'keyup' });
  assert.equal(count, 3, 'only non-capture registration remains');
  removeEventListenerW3C(target, 'keyup', fn, false);

  // Separate test: non-once first, then once registration dedups too
  count = 0;
  addEventListenerW3C(target, 'pointerdown', fn);
  addEventListenerW3C(target, 'pointerdown', fn, { once: true });
  dispatchEventW3C(target, { type: 'pointerdown' });
  dispatchEventW3C(target, { type: 'pointerdown' });
  assert.equal(count, 2, 'non-once registration stays active');

  // Capture=true and capture=false CAN coexist for the same handler.
  count = 0;
  addEventListenerW3C(target, 'keyup', fn, true);
  addEventListenerW3C(target, 'keyup', fn, false);
  assert.equal(target._listeners.get('keyup').size, 2);
  // AT_TARGET fires both capture and bubble listener slots for this callback per DOM spec
  // (invokeListener for listenerList where capture can differ — WHATWG DOM spec does NOT skip
  // bubble listeners at target, it skips based on phase==capture matching only at non-target;
  // here each distinct record is a distinct registration so both registrations invoke once).
  // Verify via separate callbacks with capture=true vs false so per-callback dedup is explicit:
  target._listeners.clear();
  let capCount = 0;
  let bubCount = 0;
  addEventListenerW3C(target, 'keyup', () => { capCount += 1; }, true);
  addEventListenerW3C(target, 'keyup', () => { bubCount += 1; }, false);
  dispatchEventW3C(target, { type: 'keyup' });
  assert.equal(capCount, 1);
  assert.equal(bubCount, 1);

  // With DIFFERENT handler functions per capture flag, both invoke once at AT_TARGET:
  target._listeners.clear();
  count = 0;
  const capFn = () => { count += 1; };
  const bubFn = () => { count += 1; };
  addEventListenerW3C(target, 'keyup2', capFn, true);
  addEventListenerW3C(target, 'keyup2', bubFn, false);
  dispatchEventW3C(target, { type: 'keyup2' });
  assert.equal(count, 2, 'distinct callbacks for capture and bubble both fire at AT_TARGET');
  assert.equal(target._listeners.get('keyup2').size, 2);

  // removeEventListener on `keyup` still removes matching capture=false record:
  addEventListenerW3C(target, 'keyup', fn, true);
  addEventListenerW3C(target, 'keyup', fn, false);
  count = 0;
  dispatchEventW3C(target, { type: 'keyup' });
  assert.equal(count, 2, 'capture=true and capture=false are two distinct listeners, both fire at AT_TARGET');

  // removeEventListener matches capture flag only.
  removeEventListenerW3C(target, 'keyup', fn, true);
  assert.equal(target._listeners.get('keyup').size, 1);
  dispatchEventW3C(target, { type: 'keyup' });
  assert.equal(count, 3, 'only non-capture registration remains');
});

test('events: preventDefault returns false on dispatchEvent and is ignored when cancelable is false or listener is passive', () => {
  const { target } = makeChain(['div', 'button']);

  addEventListenerW3C(target, 'click', (e) => e.preventDefault());
  assert.equal(dispatchEventW3C(target, { type: 'click', cancelable: true }), false);
  assert.equal(dispatchEventW3C(target, { type: 'click', cancelable: false }), true);

  // Passive listener's preventDefault is ignored.
  addEventListenerW3C(target, 'wheel', (e) => e.preventDefault(), { passive: true });
  assert.equal(dispatchEventW3C(target, { type: 'wheel', cancelable: true }), true);
});

test('events: add during dispatch on current node does NOT fire this turn, on unreached bubble ancestor DOES fire; remove skips listener', () => {
  const { nodes, target } = makeChain(['body', 'div', 'button']);
  const [body, , button] = nodes;
  const log = [];

  const lateOnButton = () => log.push('added-during-dispatch-on-target');
  const lateOnBody = () => log.push('added-during-dispatch-on-body-ancestor');
  const victim = () => log.push('victim-should-not-run');

  addEventListenerW3C(button, 'click', () => {
    log.push('first');
    addEventListenerW3C(button, 'click', lateOnButton);
    // Chromium 140 (M102 ev-024): body bubble phase has not started yet, so a bubble
    // listener added to body now IS invoked when bubbling reaches body this dispatch.
    addEventListenerW3C(body, 'click', lateOnBody);
    removeEventListenerW3C(button, 'click', victim);
  });
  addEventListenerW3C(button, 'click', victim);
  addEventListenerW3C(button, 'click', () => log.push('third-survives'));

  dispatchEventW3C(target, { type: 'click', bubbles: true });
  assert.deepEqual(log, ['first', 'third-survives', 'added-during-dispatch-on-body-ancestor']);
  assert.equal(log.includes('added-during-dispatch-on-target'), false, 'addition on target AT_TARGET visit must wait until next dispatch');

  // On next dispatch lateOnButton and lateOnBody DO run (lateOnButton once — deduped).
  log.length = 0;
  dispatchEventW3C(target, { type: 'click', bubbles: true });
  assert.deepEqual(log, [
    'first',
    'third-survives',
    'added-during-dispatch-on-target',
    'added-during-dispatch-on-body-ancestor',
  ]);
  assert.equal(log.filter((x) => x === 'victim-should-not-run').length, 0);
});

test('events: event object leaves no global propagation residue — same event object reusable across dispatches and nodes', () => {
  const { nodes, target } = makeChain(['body', 'div', 'button']);
  const [body, div, button] = nodes;
  const log = [];

  addEventListenerW3C(button, 'click', (e) => {
    log.push('button-1');
    e.stopImmediatePropagation();
    e.preventDefault();
  });
  addEventListenerW3C(button, 'click', () => log.push('button-should-not-run'));
  addEventListenerW3C(body, 'click', (e) => {
    log.push('body-bub');
    e.stopPropagation();
  });

  const evt = { type: 'click', bubbles: true, cancelable: true };
  const r1 = dispatchEventW3C(target, evt);
  assert.equal(r1, false);
  assert.deepEqual(log, ['button-1']);
  assert.equal(evt.eventPhase, 0, 'eventPhase reset to EVENT_NONE (0)');
  assert.equal(evt.currentTarget, null);
  assert.equal(evt.cancelBubble, false, 'cancelBubble cleared after dispatch');
  assert.equal(evt.propagationStopped, undefined);

  // Reuse the SAME event object on a different target with fresh listener: must propagate normally.
  const cleanLog = [];
  const fresh = createEventTargetNode('p');
  const wrap = createEventTargetNode('article');
  wrap._children.push(fresh);
  fresh.parentElement = wrap;
  addEventListenerW3C(fresh, 'click', () => cleanLog.push('fresh-target'));
  addEventListenerW3C(wrap, 'click', () => cleanLog.push('wrap-bubble'));

  const r2 = dispatchEventW3C(fresh, evt);
  assert.equal(r2, false, 'defaultPrevented remains sticky per spec once cancelled');
  assert.deepEqual(cleanLog, ['fresh-target', 'wrap-bubble'], 'propagation flags did not leak to second dispatch');
});

test('events: handleEvent objects, boolean options third arg, signal abort, and on* handler support', () => {
  const { target } = makeChain(['div', 'span']);
  const seen = [];
  const listenerObj = {
    handleEvent(e) { seen.push('handleEvent:' + e.type + ':' + (e.currentTarget === target)); },
  };
  addEventListenerW3C(target, 'custom', listenerObj, true);
  addEventListenerW3C(target, 'custom', listenerObj, true); // dedup
  assert.equal(target._listeners.get('custom').size, 1);

  // Boolean options true vs false distinguish capture in storage.
  addEventListenerW3C(target, 'custom', listenerObj, false);
  assert.equal(target._listeners.get('custom').size, 2, 'capture=true and capture=false are distinct registrations');
  assert.equal(target._listeners.get('custom').size, 2);

  // On capture phase of an ancestor, only capture:true records run (per spec phase filter).
  const parent = createEventTargetNode('div');
  const child = createEventTargetNode('span');
  parent._children.push(child);
  child.parentElement = parent;
  const capLog = [];
  addEventListenerW3C(parent, 'custom', () => capLog.push('cap'), true);
  addEventListenerW3C(parent, 'custom', () => capLog.push('bub'), false);
  dispatchEventW3C(child, { type: 'custom', bubbles: false });
  assert.deepEqual(capLog, ['cap'], 'non-bubbling bubbles=false: capture on ancestor runs, bubble does not');

  // handleEvent object invocation works cleanly:
  const objSeen = [];
  const objListener = { handleEvent(e) { objSeen.push(e.type + ':' + (e.currentTarget === child)); } };
  addEventListenerW3C(child, 'custom', objListener);
  addEventListenerW3C(child, 'custom', objListener);
  assert.equal(child._listeners.get('custom').size, 1);
  dispatchEventW3C(child, { type: 'custom', bubbles: false });
  assert.deepEqual(objSeen, ['custom:true']);

  // Signal abort removes listener
  const ac = new AbortController();
  const sigSeen = [];
  addEventListenerW3C(target, 'abortable', () => sigSeen.push(1), { signal: ac.signal });
  dispatchEventW3C(target, { type: 'abortable' });
  ac.abort();
  dispatchEventW3C(target, { type: 'abortable' });
  assert.equal(sigSeen.length, 1);

  // on* property handler runs on target and bubble phases
  const onLog = [];
  target.onclick = () => onLog.push('onclick');
  dispatchEventW3C(target, { type: 'click', bubbles: true });
  assert.deepEqual(onLog, ['onclick']);
});

test('events: dispatchEventW3C works with plain fake nodes lacking _listeners or using array-based _listeners and tree.js-style records', () => {
  const root = { tagName: 'DIV', nodeType: 1, _listeners: new Map(), _children: [], parentElement: null };
  const child = { tagName: 'BUTTON', nodeType: 1, _listeners: new Map([['click', new Set()]]), _children: [], parentElement: root };
  root._children.push(child);

  let n = 0;
  // tree.js-shaped records { handler, once } directly in _listeners Set
  child._listeners.get('click').add({ handler: () => { n += 10; }, once: true });
  child._listeners.get('click').add({ handler: () => { n += 1; } });

  dispatchEventW3C(child, { type: 'click' }, [root, child]);
  assert.equal(n, 11);
  dispatchEventW3C(child, { type: 'click' }, [root, child]);
  assert.equal(n, 12);

  // Bare plain object without _listeners can also serve as dispatch root
  const bare = {};
  assert.equal(dispatchEventW3C(bare, { type: 'ping' }), true);
});

test('events: supports plain object _listeners stores, listeners Map stores, and plain-array records', () => {
  // Plain object store { click: [...] } is NOT overwritten by a Map
  const root = { tagName: 'DIV', _listeners: { click: [] }, parentElement: null };
  const mid = { tagName: 'SECTION', listeners: new Map(), parentElement: root };
  const leaf = { tagName: 'BUTTON', _listeners: { click: [] }, parentElement: mid };
  const log = [];
  root._listeners.click.push({ handler: () => log.push('root-cap'), capture: true, once: false });
  leaf._listeners.click.push({ handler: () => log.push('leaf-bub'), capture: false, once: false });
  mid.listeners.set('click', [{ handler: () => log.push('mid-cap'), capture: true }]);
  dispatchEventW3C(leaf, { type: 'click', bubbles: true });
  assert.deepEqual(log, ['root-cap', 'mid-cap', 'leaf-bub']);
  assert.ok(! (root._listeners instanceof Map));
});
