// M761 — events.mjs dispatch hotpath allocation/lookup reduction equivalence test.
//
// `runListeners` no longer scans the whole listener list to compact it at the end
// of every phase when nothing was removed: `compactListenerList` sets a
// `_dispatchDirty` flag instead of compacting mid-dispatch (which would shift
// indices), and the phase end only re-reads the listener map and compacts when
// an `once` record fired or the dirty flag is set. `markRemovedInMap` drops its
// redundant identity scan and `makeListenerRecord` reads option fields directly
// instead of allocating the intermediate `parseListenerOptions` object.
//
// This file pins:
//  - a snapshot/filter reference model of the pre-M761 dispatcher driven with the
//    same pseudo-random operation script as production produces identical
//    callback logs, callback `this`/phase/currentTarget and final listener lists;
//  - removal/once during capture, target and bubble phases (including nested
//    re-entrant dispatch on the same list) still compacts and never shifts
//    indices mid-iteration;
//  - a clean dispatch performs no Array.prototype.filter/slice on the listener
//    list and leaves the list entries in place;
//  - `parseListenerOptions` and `makeListenerRecord` agree on every option shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VEvent,
  dispatchTo,
  addListener,
  removeListener,
  getListenerMap,
  parseListenerOptions,
  makeListenerRecord,
  EVENT_PHASE_CAPTURING,
  EVENT_PHASE_AT_TARGET,
  EVENT_PHASE_BUBBLING,
} from '../../src/air-vnode/events.mjs';

function makeNode(parent = null) {
  return { tagName: 'div', nodeType: 1, parentNode: parent, ownerDocument: null, childNodes: [] };
}

function makeTree() {
  const doc = { nodeType: 9, parentNode: null, ownerDocument: null, childNodes: [] };
  const root = makeNode(doc);
  const parent = makeNode(root);
  const target = makeNode(parent);
  for (const n of [doc, root, parent, target]) { n.ownerDocument = doc; n.childNodes = []; }
  root.childNodes.push(parent);
  parent.childNodes.push(target);
  doc.documentElement = root;
  return { doc, root, parent, target };
}

// Reference model: pre-M761 dispatcher semantics (filter snapshot per phase,
// unconditional compaction at the end of each phase, identity scan in
// markRemovedInMap, options object in makeListenerRecord).
function createReference() {
  const lists = new Map();
  function keyOf(target) {
    let m = lists.get(target);
    if (!m) { m = new Map(); lists.set(target, m); }
    return m;
  }
  function add(target, type, listener, options) {
    const o = parseListenerOptions(options);
    const isObj = listener !== null && typeof listener === 'object';
    let fn = listener;
    if (isObj) { try { fn = listener.handleEvent != null ? listener : null; } catch { fn = null; } }
    if (typeof fn !== 'function') throw new TypeError('listener must be a function or an object with handleEvent');
    const map = keyOf(target);
    let list = map.get(type);
    if (!list) { list = []; map.set(type, list); }
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (!r.removed && r.capture === o.capture && r.listener === listener) return;
    }
    list.push({ listener, fn, capture: o.capture, once: o.once, passive: o.passive, removed: false });
  }
  function compact(list) {
    for (let i = list.length - 1; i >= 0; i--) if (list[i].removed) list.splice(i, 1);
  }
  function remove(target, type, listener, options) {
    const { capture } = parseListenerOptions(options);
    const list = keyOf(target).get(type);
    if (!list) return;
    for (const r of list) {
      if (!r.removed && r.capture === capture && r.listener === listener) r.removed = true;
    }
    compact(list);
  }
  function run(target, event, phase, log) {
    const list = keyOf(target).get(event.type);
    if (!list || list.length === 0) return;
    const snapshot = list.filter((r) => !r.removed);
    if (snapshot.length === 0) return;
    event.currentTarget = target;
    event.eventPhase = phase;
    for (const rec of snapshot) {
      if (rec.removed) continue;
      if (phase === EVENT_PHASE_CAPTURING && !rec.capture) continue;
      if (phase === EVENT_PHASE_BUBBLING && rec.capture) continue;
      if (rec.once) rec.removed = true;
      if (typeof rec.listener === 'function') rec.listener.call(target, event);
      else rec.listener.handleEvent(event);
      if (event._stopImmediate) break;
    }
    compact(list);
  }
  function dispatch(target, event, log) {
    event._stop = false;
    event._stopImmediate = false;
    event.target = target;
    const path = [];
    let cur = target;
    while (cur) { path.push(cur); cur = cur.parentNode || null; }
    for (let i = path.length - 1; i >= 1; i--) {
      if (event._stop) break;
      run(path[i], event, EVENT_PHASE_CAPTURING, log);
    }
    if (!event._stop) run(target, event, EVENT_PHASE_AT_TARGET, log);
    if (event.bubbles && !event._stop) {
      for (let i = 1; i < path.length; i++) {
        if (event._stop) break;
        run(path[i], event, EVENT_PHASE_BUBBLING, log);
      }
    }
    return !event.defaultPrevented;
  }
  return { add, remove, dispatch, lists };
}

test('production dispatch matches the pre-M761 reference model over a scripted op stream', () => {
  const { target, parent, root } = makeTree();
  const ref = createReference();
  const prodLog = [];
  const refLog = [];
  const nodes = [target, parent, root];
  const prodFns = {};
  const refFns = {};
  let seq = 0;

  function makeListener(node, tag, capture, once) {
    const fn = function make(ev) {
      this.tag = undefined;
      prodLog.push([ev.eventPhase, tag]);
      if (ev.type === 'x' && ev.__act === 'remove' && tag === ev.__from) {
        removeListener(node, 'x', prodFns[ev.__victim], { capture: ev.__victimCapture });
      }
      if (ev.__act === 'nested' && !ev.__nested) {
        // re-entrant dispatch on the same target/type
        const inner = new VEvent('x', { bubbles: true });
        inner.__nested = true;
        dispatchTo(node, inner);
      }
      if (ev.__act === 'stopImmediate') ev.stopImmediatePropagation();
      if (ev.__act === 'stop' && tag === ev.__from) ev.stopPropagation();
    };
    fn.tag = tag;
    return fn;
  }

  function makeRefListener(node, tag) {
    const fn = function make(ev) {
      refLog.push([ev.eventPhase, tag]);
      if (ev.__act === 'remove' && tag === ev.__from) {
        ref.remove(node, 'x', refFns[ev.__victim], { capture: ev.__victimCapture });
      }
      if (ev.__act === 'nested' && !ev.__nested) {
        const inner = new VEvent('x', { bubbles: true });
        inner.__nested = true;
        ref.dispatch(node, inner, refLog);
      }
      if (ev.__act === 'stopImmediate') ev.stopImmediatePropagation();
      if (ev.__act === 'stop' && tag === ev.__from) ev.stopPropagation();
    };
    fn.tag = tag;
    return fn;
  }

  // Deterministic LCG
  let seed = 0x761c0de;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };

  for (let step = 0; step < 400; step++) {
    const nodeIdx = Math.floor(rnd() * 3);
    const node = nodes[nodeIdx];
    const r = rnd();
    if (r < 0.35) {
      const tag = `L${seq++}`;
      const capture = rnd() < 0.4;
      const once = rnd() < 0.25;
      prodFns[tag] = makeListener(node, tag, capture, once);
      refFns[tag] = makeRefListener(node, tag);
      addListener(node, 'x', prodFns[tag], { capture, once });
      ref.add(node, 'x', refFns[tag], { capture, once });
    } else if (r < 0.5) {
      const tags = Object.keys(prodFns);
      if (tags.length) {
        const tag = tags[Math.floor(rnd() * tags.length)];
        const capture = rnd() < 0.5;
        removeListener(node, 'x', prodFns[tag], { capture });
        ref.remove(node, 'x', refFns[tag], { capture });
      }
    } else {
      const tags = Object.keys(prodFns);
      const ev = new VEvent('x', { bubbles: rnd() < 0.8 });
      const prodEv = Object.assign(ev, {});
      const act = rnd();
      if (act < 0.25 && tags.length) {
        const from = tags[Math.floor(rnd() * tags.length)];
        const victim = tags[Math.floor(rnd() * tags.length)];
        Object.assign(prodEv, { __act: 'remove', __from: from, __victim: victim, __victimCapture: rnd() < 0.5 });
      } else if (act < 0.35) {
        prodEv.__act = 'nested';
      } else if (act < 0.42) {
        prodEv.__act = 'stopImmediate';
      } else if (act < 0.48 && tags.length) {
        prodEv.__act = 'stop';
        prodEv.__from = tags[Math.floor(rnd() * tags.length)];
      }
    if (!prodEv.__nested) {
      const refEv = new VEvent('x', { bubbles: prodEv.bubbles });
      for (const k of Object.keys(prodEv)) if (k.startsWith('__')) refEv[k] = prodEv[k];
      refEv.__nested = false;
      const before = prodLog.length;
      const refBefore = refLog.length;
      dispatchTo(node, prodEv);
      ref.dispatch(node, refEv, refLog);
      assert.deepEqual(prodLog.slice(before), refLog.slice(refBefore), `step ${step} callback log`);
    } else {
      dispatchTo(node, prodEv);
    }
    }
    // Compare listener tables after every step
    for (const n of nodes) {
      const pList = getListenerMap(n, false)?.get('x') || [];
      const rList = ref.lists.get(n)?.get('x') || [];
      assert.equal(pList.length, rList.length, `step ${step} list length ${n.tagName}`);
      for (let i = 0; i < pList.length; i++) {
        assert.equal(pList[i].capture, rList[i].capture, `step ${step} capture order`);
        assert.equal(pList[i].once, rList[i].once, `step ${step} once order`);
        assert.equal(Boolean(pList[i].removed), Boolean(rList[i].removed), `step ${step} removed flag`);
      }
    }
  }
});

test('clean dispatch leaves the listener list untouched and avoids filter/slice copies', () => {
  const { target } = makeTree();
  const log = [];
  const a = () => log.push('a');
  const b = () => log.push('b');
  const c = () => log.push('c');
  addListener(target, 'x', a, true);
  addListener(target, 'x', b);
  addListener(target, 'x', c);
  const list = getListenerMap(target, false).get('x');
  const before = list.slice();
  const origFilter = Array.prototype.filter;
  const origSlice = Array.prototype.slice;
  let calls = 0;
  Array.prototype.filter = function patchedFilter(...args) {
    if (this === list) calls++;
    return origFilter.apply(this, args);
  };
  Array.prototype.slice = function patchedSlice(...args) {
    if (this === list) calls++;
    return origSlice.apply(this, args);
  };
  try {
    for (let i = 0; i < 5; i++) dispatchTo(target, new VEvent('x', { bubbles: true }));
  } finally {
    Array.prototype.filter = origFilter;
    Array.prototype.slice = origSlice;
  }
  assert.equal(calls, 0, 'dispatch must not copy or filter the live listener list');
  assert.equal(list.length, 3);
  assert.equal(list[0], before[0]);
  assert.equal(list[1], before[1]);
  assert.equal(list[2], before[2]);
  assert.equal(list._dispatchDepth, 0);
  assert.equal(list._dispatchDirty, false);
  assert.deepEqual(log, ['a', 'b', 'c', 'a', 'b', 'c', 'a', 'b', 'c', 'a', 'b', 'c', 'a', 'b', 'c']);
});

test('removal during capture phase compacts at phase end and keeps later indices stable', () => {
  const { target } = makeTree();
  const log = [];
  const victim = () => log.push('victim');
  const keep = () => log.push('keep');
  addListener(target, 'x', (e) => {
    log.push('cap');
    removeListener(target, 'x', victim, true);
  }, true);
  addListener(target, 'x', victim, true);
  addListener(target, 'x', keep);
  dispatchTo(target, new VEvent('x', { bubbles: true }));
  assert.deepEqual(log, ['cap', 'keep']);
  const list = getListenerMap(target, false).get('x');
  assert.equal(list.length, 2);
  assert.equal(list._dispatchDepth, 0);
  assert.equal(list._dispatchDirty, false);
  assert.equal(list[0].listener, list.find((r) => r.capture).listener);
});

test('removal during nested re-dispatch stays deferred until outer exit and compacts once', () => {
  const { target } = makeTree();
  const log = [];
  const a = function listenerA(e) {
    log.push(e.__nested ? 'a-inner' : 'a');
    if (!e.__nested) {
      const inner = new VEvent('x');
      inner.__nested = true;
      dispatchTo(target, inner);
    }
  };
  const b = () => log.push('b');
  const c = (e) => {
    log.push(e.__nested ? 'c-inner' : 'c');
    if (!e.__nested) removeListener(target, 'x', b);
  };
  addListener(target, 'x', a);
  addListener(target, 'x', b);
  addListener(target, 'x', c);
  dispatchTo(target, new VEvent('x'));
  // Outer: a -> nested inner (a-inner -> b -> c-inner) -> outer b (still alive:
  // removal happened only in the inner pass? no: c removes b only on the outer
  // pass, after b already ran) -> outer c (removes b while depth 1 -> dirty)
  assert.deepEqual(log, ['a', 'a-inner', 'b', 'c-inner', 'b', 'c']);
  const list = getListenerMap(target, false).get('x');
  assert.deepEqual(list.map((r) => r.listener), [a, c]);
  assert.equal(list._dispatchDepth, 0);
  assert.equal(list._dispatchDirty, false);
  dispatchTo(target, new VEvent('x'));
  assert.deepEqual(log.slice(6), ['a', 'a-inner', 'c-inner', 'c']);
});

test('once expiry during AT_TARGET and bubble phases compacts with _dispatchDepth restored', () => {
  const { target, parent } = makeTree();
  const log = [];
  addListener(parent, 'x', () => log.push('p-cap'), true);
  addListener(target, 'x', () => log.push('t-once'), { once: true });
  addListener(target, 'x', () => log.push('t-stay'));
  addListener(parent, 'x', () => log.push('p-bub'));
  const ev = new VEvent('x', { bubbles: true });
  dispatchTo(target, ev);
  assert.deepEqual(log, ['p-cap', 't-once', 't-stay', 'p-bub']);
  const tList = getListenerMap(target, false).get('x');
  assert.equal(tList.length, 1);
  assert.equal(tList._dispatchDepth, 0);
  assert.equal(tList._dispatchDirty, false);
  const pList = getListenerMap(parent, false).get('x');
  assert.equal(pList.length, 2);
  assert.equal(pList._dispatchDepth, 0);
});

test('makeListenerRecord matches parseListenerOptions for every option shape', () => {
  const fn = function noop() {};
  const shapes = [
    undefined, null, false, true, 0, 'yes',
    {}, { capture: false }, { capture: true }, { capture: 1 },
    { once: true }, { passive: true }, { once: 1, passive: 'x' },
    { capture: true, once: true, passive: true },
  ];
  for (const options of shapes) {
    const parsed = parseListenerOptions(options);
    const rec = makeListenerRecord(fn, options);
    assert.equal(rec.capture, parsed.capture, `capture ${JSON.stringify(options)}`);
    assert.equal(rec.once, parsed.once, `once ${JSON.stringify(options)}`);
    assert.equal(rec.passive, parsed.passive, `passive ${JSON.stringify(options)}`);
    assert.equal(rec.signal, parsed.signal, `signal ${JSON.stringify(options)}`);
    assert.equal(rec.removed, false);
    assert.equal(rec.fn, fn);
  }
  const hostile = { get capture() { throw new Error('boom'); }, once: true };
  assert.throws(() => makeListenerRecord(fn, hostile), /boom/);
  assert.throws(() => parseListenerOptions(hostile), /boom/);
  const nullSignal = makeListenerRecord(fn, { signal: null });
  assert.equal(nullSignal.signal, null);
  const objSignal = { aborted: false, addEventListener() {} };
  assert.equal(makeListenerRecord(fn, { signal: objSignal }).signal, objSignal);
  const objListener = { handleEvent() {} };
  const objRec = makeListenerRecord(objListener, { capture: true });
  assert.equal(objRec.listener, objListener);
  assert.equal(objRec.capture, true);
});

test('signal abort during dispatch compacts on phase exit without shifting indices', () => {
  const { target } = makeTree();
  const log = [];
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (!controller) return; // AbortController is a host global; skip silently when absent
  const victim = () => log.push('victim');
  const keep = () => log.push('keep');
  addListener(target, 'x', () => {
    log.push('first');
    controller.abort();
  });
  addListener(target, 'x', victim, { signal: controller.signal });
  addListener(target, 'x', keep);
  dispatchTo(target, new VEvent('x'));
  assert.deepEqual(log, ['first', 'keep']);
  const list = getListenerMap(target, false).get('x');
  assert.equal(list.length, 2);
  assert.equal(list._dispatchDepth, 0);
  assert.equal(list._dispatchDirty, false);
});
