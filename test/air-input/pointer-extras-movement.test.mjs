/**
 * M960: bridge-dispatched pointer/mouse `movementX`/`movementY` and pointer
 * `getCoalescedEvents()`/`getPredictedEvents()` surface.
 *
 * Rule under test (documented in bridge.mjs header):
 * - Per-pointerId baseline keyed by pointerId (never a single global last pos).
 * - `pointerdown` records baseline at (x, y) and dispatches movement 0.
 * - `pointermove` dispatches `cur - prev` for the SAME pointerId (0 if that
 *   pointerId has no baseline yet, e.g. hover move before first down) and advances it.
 * - Synthesized compat `mousemove` reuses the exact same movement values (not doubled).
 * - `pointerup` / `pointercancel` (and touch-action cancel / residual cancelled moves)
 *   clear that pointerId's baseline, so the next sequence starts fresh.
 * - Explicit `mousemove` channel uses its own mouse-device baseline and respects
 *   existing duplicate-mouse suppression.
 * - `getCoalescedEvents()` / `getPredictedEvents()` return a FRESH array of shallow
 *   event-like snapshots on every call; mutating returned arrays/elements never
 *   corrupts subsequent calls or the live event, and hostile inputs never throw.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

import {
  collect, ev, makeHarness, rect,
} from './helpers.mjs';

const inlineCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const inlineCoreAdapter = createInlineCoreAdapter({ exports: inlineCoreExports, memory: inlineCoreExports.memory });
const priorInlineCoreProvider = getInlineCoreAdapterProvider();

setInlineCoreAdapterProvider(() => inlineCoreAdapter);

test.after(() => {
  setInlineCoreAdapterProvider(priorInlineCoreProvider);
});

function scene(bridgeOptions = {}) {
  const h = makeHarness({ bridge: bridgeOptions });
  h.d.body.innerHTML = '<div id="pad" style="touch-action:none"></div><div id="other"></div>';
  h.pad = h.d.getElementById('pad');
  h.other = h.d.getElementById('other');
  h.setRect(h.pad, rect(0, 0, 800, 600));
  h.setRect(h.other, rect(800, 0, 200, 600));
  return h;
}

function p(type, x, y, extra = {}) {
  return ev(type, x, y, {
    pointerId: 1,
    pointerType: 'mouse',
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    button: 0,
    timeStamp: 1000,
    ...extra,
  });
}

function pairDiffs(events) {
  return events.map((e) => [e.movementX, e.movementY]);
}

test('M960 sequential pointermove deltas are exact and reset baseline on each pointerdown', () => {
  const h = scene();
  const pm = [];
  const mm = [];
  const pd = [];
  const md = [];
  const mu = [];
  const pu = [];
  collect(h.d, 'pointermove', pm);
  collect(h.d, 'mousemove', mm);
  collect(h.d, 'pointerdown', pd);
  collect(h.d, 'mousedown', md);
  collect(h.d, 'mouseup', mu);
  collect(h.d, 'pointerup', pu);

  h.bridge.handleInput(p('pointerdown', 100, 200, { timeStamp: 1010 }));
  assert.deepEqual(pairDiffs(pd), [[0, 0]]);
  assert.deepEqual(pairDiffs(md), [[0, 0]], 'mousedown movement 0');

  const steps = [
    [130, 215, 30, 15],
    [130, 215, 0, 0],
    [90, 180, -40, -35],
    [101, 177, 11, -3],
  ];
  let t = 1020;
  for (const [x, y, dx, dy] of steps) {
    h.bridge.handleInput(p('pointermove', x, y, { timeStamp: t }));
    t += 10;
    const lastP = pm.at(-1);
    const lastM = mm.at(-1);
    assert.deepEqual([lastP.movementX, lastP.movementY], [dx, dy], `pointermove -> (${x},${y}) delta`);
    assert.deepEqual([lastM.movementX, lastM.movementY], [dx, dy], `compat mousemove matches pointermove (not doubled)`);
    assert.equal(lastM.clientX, x);
    assert.equal(lastM.clientY, y);
  }
  assert.deepEqual(pairDiffs(pm), steps.map((s) => [s[2], s[3]]));
  assert.deepEqual(pairDiffs(mm), steps.map((s) => [s[2], s[3]]));

  h.bridge.handleInput(p('pointerup', 101, 177, { timeStamp: 2000 }));
  assert.deepEqual(pairDiffs(pu), [[0, 0]]);
  assert.deepEqual(pairDiffs(mu), [[0, 0]]);

  // After pointerup the baseline is cleaned: re-press elsewhere -> first move from new down point.
  h.bridge.handleInput(p('pointerdown', 300, 400, { timeStamp: 2010 }));
  h.bridge.handleInput(p('pointermove', 307, 391, { timeStamp: 2020 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [7, -9], 'new down re-baselines per pointerId');

  // Hover move without pointerdown for a brand-new pointerId has movement 0.
  h.bridge.handleInput(p('pointermove', 50, 60, { pointerId: 99, buttons: 0, timeStamp: 2030 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [0, 0], 'first-ever move for new pointerId is 0');
  h.bridge.handleInput(p('pointermove', 65, 55, { pointerId: 99, buttons: 0, timeStamp: 2040 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [15, -5], 'subsequent hover moves accumulate from prior hover position');
  h.bridge.dispose();
});

test('M960 two interleaved pointerIds never cross-contaminate movement deltas', () => {
  const h = scene();
  const pm = [];
  collect(h.d, 'pointermove', pm);

  h.bridge.handleInput(p('pointerdown', 10, 10, { pointerId: 1, timeStamp: 1001 }));
  h.bridge.handleInput(p('pointerdown', 500, 500, { pointerId: 2, timeStamp: 1002 }));

  h.bridge.handleInput(p('pointermove', 15, 20, { pointerId: 1, timeStamp: 1003 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [5, 10], 'pointer 1 first delta vs its own down');

  h.bridge.handleInput(p('pointermove', 480, 520, { pointerId: 2, timeStamp: 1004 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [-20, 20], 'pointer 2 delta vs pointer 2 down (not pointer 1!)');

  h.bridge.handleInput(p('pointermove', 21, 25, { pointerId: 1, timeStamp: 1005 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [6, 5], 'pointer 1 delta resumes from pointer 1 last pos');

  // pointerId 1 up must NOT clear pointerId 2 baseline.
  h.bridge.handleInput(p('pointerup', 21, 25, { pointerId: 1, timeStamp: 1006 }));
  h.bridge.handleInput(p('pointermove', 475, 515, { pointerId: 2, timeStamp: 1007 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [-5, -5], 'pointer 2 survives pointer 1 release');

  // pointerId 1 after up+cancel is clean; pointerId 2 cancel also clears.
  h.bridge.handleInput(p('pointermove', 400, 400, { pointerId: 1, buttons: 0, timeStamp: 1008 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [0, 0], 'pointer 1 entry was removed on up');
  h.bridge.handleInput(p('pointercancel', 475, 515, { pointerId: 2, timeStamp: 1009 }));
  h.bridge.handleInput(p('pointermove', 700, 700, { pointerId: 2, buttons: 0, timeStamp: 1010 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [0, 0], 'pointercancel clears baseline entry');
  h.bridge.dispose();
});

test('M960 touch changedTouches batch dispatches per-finger movement without cross-talk', () => {
  const h = scene();
  const pm = [];
  collect(h.d, 'pointermove', pm);

  h.bridge.handleInput(ev('touchstart', 0, 0, {
    timeStamp: 100,
    changedTouches: [
      { identifier: 11, clientX: 100, clientY: 100 },
      { identifier: 22, clientX: 300, clientY: 300 },
    ],
  }));
  h.bridge.handleInput(ev('touchmove', 0, 0, {
    timeStamp: 110,
    changedTouches: [
      { identifier: 11, clientX: 112, clientY: 95 },
      { identifier: 22, clientX: 290, clientY: 320 },
    ],
  }));
  assert.deepEqual(pairDiffs(pm), [[12, -5], [-10, 20]]);

  h.bridge.handleInput(ev('touchmove', 0, 0, {
    timeStamp: 120,
    changedTouches: [
      { identifier: 22, clientX: 285, clientY: 325 },
      { identifier: 11, clientX: 120, clientY: 100 },
    ],
  }));
  assert.deepEqual(pairDiffs(pm), [[12, -5], [-10, 20], [-5, 5], [8, 5]], 'order-swapped touch batch still uses per-finger baseline');

  h.bridge.handleInput(ev('touchend', 0, 0, {
    timeStamp: 130,
    changedTouches: [
      { identifier: 11, clientX: 120, clientY: 100 },
      { identifier: 22, clientX: 285, clientY: 325 },
    ],
  }));
  h.bridge.dispose();
});

test('M960 explicit mousemove channel computes deltas, respects dedup and stays independent of pointer deltas', () => {
  const h = scene();
  const mm = [];
  const pm = [];
  collect(h.d, 'mousemove', mm);
  collect(h.d, 'pointermove', pm);

  // Pointer sequence with suppression of compat mouse on pointermove? Compat is not suppressed for move alone.
  h.bridge.handleInput(p('pointerdown', 10, 10, { pointerId: 1, timeStamp: 500 }));
  h.bridge.handleInput(p('pointermove', 30, 25, { pointerId: 1, timeStamp: 510 }));
  assert.equal(pm.at(-1).movementX, 20);
  assert.equal(mm.at(-1).movementX, 20, 'synthesized compat mousemove');

  // Duplicate explicit mousemove matching the synthesized compat mousemove is suppressed by existing dedup.
  const beforeMm = mm.length;
  const retDup = h.bridge.handleInput(ev('mousemove', 30, 25, { timeStamp: 510, button: 0, buttons: 1 }));
  assert.equal(retDup, false, 'duplicate explicit mousemove swallowed');
  assert.equal(mm.length, beforeMm, 'no duplicate mousemove dispatched');
  assert.equal(h.bridge.getState().stats.suppressedDuplicates >= 1, true);

  // Explicit mouse channel sequence on its own:
  h.bridge.handleInput(ev('mousedown', 200, 200, { timeStamp: 600, buttons: 1 }));
  h.bridge.handleInput(ev('mousemove', 215, 190, { timeStamp: 610, buttons: 1 }));
  assert.deepEqual([mm.at(-1).movementX, mm.at(-1).movementY], [15, -10], 'explicit mousemove uses explicit mousedown baseline');
  h.bridge.handleInput(ev('mousemove', 200, 210, { timeStamp: 620, buttons: 1 }));
  assert.deepEqual([mm.at(-1).movementX, mm.at(-1).movementY], [-15, 20], 'second explicit mousemove delta from prior explicit move');

  // Pointer path unaffected by explicit mouse positions:
  h.bridge.handleInput(p('pointermove', 40, 35, { pointerId: 1, timeStamp: 630 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [10, 10], 'pointer 1 baseline unaffected by explicit mouse moves');

  h.bridge.handleInput(ev('mouseup', 200, 210, { timeStamp: 640 }));
  h.bridge.dispose();
});

test('M960 compat mousemove not dispatched when suppressed, but pointer movement unaffected', () => {
  const h = scene();
  const mm = [];
  const pm = [];
  collect(h.d, 'mousemove', mm);
  collect(h.d, 'pointermove', pm);
  h.pad.addEventListener('pointerdown', (e) => e.preventDefault());

  h.bridge.handleInput(p('pointerdown', 50, 50, { timeStamp: 1000 }));
  h.bridge.handleInput(p('pointermove', 60, 45, { timeStamp: 1010 }));
  h.bridge.handleInput(p('pointermove', 70, 50, { timeStamp: 1020 }));
  assert.deepEqual(pairDiffs(pm), [[10, -5], [10, 5]]);
  assert.deepEqual(pairDiffs(mm), [], 'all compat mouse events including mousedown suppressed by pointerdown preventDefault');
  h.bridge.dispose();
});

test('M960 getCoalescedEvents/getPredictedEvents exist on pointer events, non-enumerable, fresh arrays with valid positions', () => {
  const h = scene();
  const types = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
  const seen = [];
  for (const t of types) {
    h.d.addEventListener(t, (e) => {
      const co1 = e.getCoalescedEvents();
      const co2 = e.getCoalescedEvents();
      const pr1 = e.getPredictedEvents();
      const pr2 = e.getPredictedEvents();
      assert.ok(Array.isArray(co1) && Array.isArray(co2), 'arrays returned');
      assert.notEqual(co1, co2, 'getCoalescedEvents returns a FRESH array each call');
      assert.notEqual(pr1, pr2, 'getPredictedEvents returns a FRESH array each call');
      assert.notEqual(co1, pr1);
      assert.equal(co1.length, 1);
      assert.equal(pr1.length, 1);

      const snap = co1[0];
      assert.notEqual(snap, e, 'element is a shallow snapshot, not the live event itself');
      assert.notEqual(co2[0], snap, 'each call yields its own snapshot element too');
      assert.equal(snap.type, e.type);
      assert.equal(snap.clientX, e.clientX);
      assert.equal(snap.clientY, e.clientY);
      assert.equal(snap.x, e.clientX);
      assert.equal(snap.y, e.clientY);
      assert.equal(snap.pointerId, e.pointerId);
      assert.equal(snap.pointerType, e.pointerType);
      assert.equal(snap.movementX, e.movementX);
      assert.equal(snap.movementY, e.movementY);
      assert.equal(snap.target, e.target);
      assert.equal(typeof snap.preventDefault, 'function');
      assert.equal(typeof snap.getCoalescedEvents, 'function');

      // Hostile caller mutations on returned array and element:
      co1.push('junk');
      co1.splice(0, 1, 'replaced');
      pr1.length = 0;
      snap.clientX = -99999;
      snap.movementX = -777;
      snap.type = 'corrupted';

      const co3 = e.getCoalescedEvents();
      assert.deepEqual(co3.map((s) => [s.clientX, s.clientY, s.movementX, s.movementY, s.type]),
        [[e.clientX, e.clientY, e.movementX, e.movementY, e.type]], 'later calls unaffected by mutations');
      assert.ok(Number.isFinite(e.clientX) && Number.isFinite(e.movementX), 'live event numeric fields intact');
      assert.notEqual(e.type, 'corrupted', 'live event type not corrupted by snapshot write');

      seen.push({ type: e.type, x: e.clientX, y: e.clientY, keys: Object.keys(e) });
    });
  }

  h.bridge.handleInput(p('pointerdown', 40, 50, { timeStamp: 2000 }));
  h.bridge.handleInput(p('pointermove', 55, 65, { timeStamp: 2010 }));
  h.bridge.handleInput(p('pointerup', 55, 65, { timeStamp: 2020 }));
  h.bridge.handleInput(p('pointerdown', 60, 70, { timeStamp: 2030 }));
  h.bridge.handleInput(p('pointercancel', 60, 70, { timeStamp: 2040 }));

  assert.deepEqual(seen.map((s) => s.type), ['pointerdown', 'pointermove', 'pointerup', 'pointerdown', 'pointercancel']);
  for (const item of seen) {
    assert.equal(item.keys.includes('getCoalescedEvents'), false, 'methods non-enumerable so Object.keys / for-in unaffected');
    assert.equal(item.keys.includes('getPredictedEvents'), false);
    assert.equal(item.keys.includes('movementX'), true, 'movementX follows clientX/pointerId enumerable data-property convention');
  }

  // Mouse events also expose numeric movementX/Y and do not throw when read.
  const mouseSeen = [];
  h.d.addEventListener('mousemove', (e) => {
    mouseSeen.push([e.movementX, e.movementY]);
  });
  h.bridge.handleInput(ev('mousemove', 10, 10, { timeStamp: 3000 }));
  h.bridge.handleInput(ev('mousemove', 18, 14, { timeStamp: 3010 }));
  assert.deepEqual(mouseSeen, [[0, 0], [8, 4]]);
  h.bridge.dispose();
});

test('M960 capture notice events also carry movement and pointer sequence methods', () => {
  const h = scene();
  const got = [];
  const lost = [];
  collect(h.d, 'gotpointercapture', got);
  collect(h.d, 'lostpointercapture', lost);
  h.bridge.handleInput(p('pointerdown', 30, 40, { pointerId: 7, timeStamp: 1000 }));
  h.bridge.setPointerCapture(7, h.pad);
  h.bridge.releasePointerCapture(7, h.pad);
  h.bridge.handleInput(p('pointerup', 30, 40, { pointerId: 7, timeStamp: 1010 }));
  assert.equal(got.length, 1);
  assert.equal(lost.length, 1);
  for (const evObj of [got[0], lost[0]]) {
    assert.equal(typeof evObj.movementX, 'number');
    assert.equal(typeof evObj.movementY, 'number');
    assert.equal(evObj.getCoalescedEvents().length, 1);
    assert.equal(evObj.getPredictedEvents().length, 1);
  }
  h.bridge.dispose();
});

test('M960 map stays bounded (<=64 entries) over many pointerIds and clears on disconnect/dispose', () => {
  const h = scene({ platform: hPlatform() });
  const pm = [];
  collect(h.d, 'pointermove', pm);

  // Prime pointer 1 to hold a stale position that would be evicted under LRU bound.
  h.bridge.handleInput(p('pointerdown', 100, 100, { pointerId: 1, timeStamp: 1 }));
  for (let i = 2; i <= 200; i += 1) {
    h.bridge.handleInput(p('pointerdown', i * 3, i * 5, { pointerId: i, timeStamp: i * 10 }));
    // Up some, leave many un-upped (e.g. host drops up events): bound must still hold.
    if (i % 3 === 0) h.bridge.handleInput(p('pointerup', i * 3, i * 5, { pointerId: i, timeStamp: i * 10 + 1 }));
  }
  // Pointer 1's early baseline was evicted by the 64-entry cap -> hover move gets 0 instead of stale delta.
  h.bridge.handleInput(p('pointermove', 150, 150, { pointerId: 1, buttons: 0, timeStamp: 5000 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [0, 0], 'oldest entries evicted once cap exceeded');

  // disconnect clears all stored baselines.
  h.bridge.connect();
  h.bridge.handleInput(p('pointerdown', 222, 333, { pointerId: 77, timeStamp: 6000 }));
  assert.equal(h.bridge.disconnect(), true);
  h.bridge.handleInput(p('pointermove', 250, 360, { pointerId: 77, buttons: 0, timeStamp: 6010 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [0, 0], 'disconnect clears movement baseline map');
  h.bridge.dispose();
});

function hPlatform() {
  const listeners = new Set();
  return {
    onInput(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

test('M960 touch-action gesture scroll takeover clears baseline on cancel and residual moves', () => {
  const h = makeHarness({ bridge: {} });
  h.d.body.innerHTML = '<div id="scroll" style="overflow-y:auto;touch-action:pan-y"><div id="item"></div></div>';
  const scroller = h.d.getElementById('scroll');
  const item = h.d.getElementById('item');
  h.setRect(scroller, rect(0, 0, 200, 200));
  h.setRect(item, rect(0, 0, 200, 800));
  const pm = [];
  const pc = [];
  collect(h.d, 'pointermove', pm);
  collect(h.d, 'pointercancel', pc);

  h.bridge.handleInput(p('pointerdown', 20, 20, { pointerId: 5, pointerType: 'touch', timeStamp: 1000 }));
  // Vertical pan 40px: pan-y allowed on scroller -> browser takes over -> pointercancel.
  const ret = h.bridge.handleInput(p('pointermove', 20, 60, { pointerId: 5, pointerType: 'touch', timeStamp: 1010 }));
  assert.equal(ret, false);
  assert.equal(pc.length, 1);
  assert.equal(pc[0].movementX, 0);
  assert.equal(pc[0].movementY, 40);
  // Residual moves swallowed and do not leave stale baseline entries.
  h.bridge.handleInput(p('pointermove', 20, 90, { pointerId: 5, pointerType: 'touch', timeStamp: 1020 }));
  h.bridge.handleInput(p('pointerup', 20, 90, { pointerId: 5, pointerType: 'touch', timeStamp: 1030 }));
  h.bridge.handleInput(p('pointermove', 25, 100, { pointerId: 5, pointerType: 'touch', buttons: 0, timeStamp: 1040 }));
  assert.deepEqual([pm.at(-1).movementX, pm.at(-1).movementY], [0, 0]);
  h.bridge.dispose();
});

test('M960 ADR-037 hostile getters route typed errors to host error channel / fail-closed throws', () => {
  const h = scene();
  const seen = [];
  h.d.addEventListener('pointermove', (e) => {
    seen.push(e);
    // Hostile handler mutating movement and snapshot methods:
    e.movementX = 99999;
    e.getCoalescedEvents = null;
    e.getPredictedEvents = () => { throw new Error('hostile'); };
    assert.doesNotThrow(() => e.preventDefault());
  });

  // Hostile raw event with throwing getters for unrelated fields.
  const hostileRaw = {
    type: 'pointermove',
    x: 10,
    y: 20,
    pointerId: 3,
    pointerType: 'mouse',
    timeStamp: 10,
    get clientX() { throw new Error('evil clientX'); },
    get movementX() { throw new Error('evil movementX'); },
  };
  // ADR-037: hostile clientX getter throws when viewportToDocument mapping (which
  // receives raw event) or snapshot reads it; default mapping without viewportToDocument
  // does not touch raw clientX once x is present, so e.getCoalescedEvents() snapshot
  // fails closed on the throwing own getter instead of skipping it.
  // ADR-037: hostile clientX getter throws typed fail-closed error (never ignored to undefined).
  assert.throws(() => h.bridge.handleInput({ type: 'pointermove', timeStamp: 10, get clientX() { throw new Error('evil clientX'); } }), (err) => {
    assert.equal(err.code, 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
    assert.equal(err.cause.message, 'evil clientX');
    return true;
  });
  // Also fails closed with typed cause when viewportToDocument reads raw clientX.
  const h2 = makeHarness({ bridge: { viewportToDocument: (x, y, { event }) => event.clientX + y } });
  assert.throws(() => h2.bridge.handleInput(hostileRaw), (err) => {
    assert.equal(err.name, 'AirInputBridgeError');
    assert.equal(err.code, 'AIR_INPUT_VIEWPORT_MAP_FAILED');
    assert.equal(err.cause.message, 'evil clientX');
    return true;
  });
  h2.bridge.dispose();
  assert.doesNotThrow(() => h.bridge.handleInput(p('pointermove', 30, 35, { pointerId: 3, timeStamp: 20 })));
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].clientX, seen[0].clientY], [30, 35]);

  // Frozen event-like object handled without throwing even if snapshot internals freeze.
  const frozenRaw = Object.freeze({ type: 'pointerdown', x: 5, y: 6, pointerId: 4, pointerType: 'pen', timeStamp: 30 });
  assert.doesNotThrow(() => h.bridge.handleInput(frozenRaw));
  h.bridge.dispose();
});

test('M960 view-proxied event and getModifierState/preventDefault on snapshots work without throwing', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="box"></div>';
  const box = h.d.getElementById('box');
  h.setRect(box, rect(0, 0, 100, 100));
  const viewEvents = [];
  h.view.addEventListener('pointermove', (e) => {
    viewEvents.push(e);
  });
  const boxEvents = [];
  box.addEventListener('pointermove', (e) => {
    boxEvents.push(e);
  });

  h.bridge.handleInput(p('pointerdown', 10, 10, { timeStamp: 10 }));
  h.bridge.handleInput(p('pointermove', 14, 16, { timeStamp: 20, shiftKey: true }));
  h.bridge.handleInput(p('pointerup', 14, 16, { timeStamp: 30 }));

  assert.equal(boxEvents.length, 1);
  assert.equal(viewEvents.length, 1);
  const proxyEv = viewEvents[0];
  assert.equal(proxyEv.movementX, 4);
  assert.equal(proxyEv.movementY, 6);
  assert.equal(typeof proxyEv.getCoalescedEvents, 'function');
  assert.equal(typeof proxyEv.getPredictedEvents, 'function');
  const co = proxyEv.getCoalescedEvents();
  assert.equal(co.length, 1);
  assert.equal(co[0].movementX, 4);
  assert.equal(co[0].clientX, 14);
  assert.equal(co[0].getModifierState('Shift'), true);
  assert.equal(co[0].getModifierState('Alt'), false);
  assert.deepEqual(co[0].composedPath(), []);
  assert.doesNotThrow(() => co[0].preventDefault());
  assert.equal(co[0].defaultPrevented, true);
  assert.equal(boxEvents[0].defaultPrevented, false, 'snapshot preventDefault must not cancel live event');
  assert.doesNotThrow(() => co[0].getCoalescedEvents()[0].getCoalescedEvents());
  h.bridge.dispose();
});
