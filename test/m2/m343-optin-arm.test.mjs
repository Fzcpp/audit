// M343: pure-Node toothy tests for tools/m2/optin-arm.mjs.
// No browser is started; the in-page tap is exercised in a vm context with a
// fake EventTarget/element tree, and the P0 comparison/verdict/report layers
// are driven by hand-built traces.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OPTIN_P0_SCHEMA_VERSION,
  OPTIN_DUAL_ARMS,
  ARM_NATIVE,
  ARM_NATIVE_AGAIN,
  ARM_OPTIN,
  ARM_OPTIN_AGAIN,
  M2_FORMAL_SEED,
  armProfile,
  canonicalArmName,
  installEventTapInPage,
  eventTapInitScriptSource,
  readEventTapInPage,
  readOptinReadbackInPage,
  evaluateSnapshotInPage,
  randomSeedInitScriptSource,
  normalizeEventRecord,
  normalizeEventRecords,
  normalizeEventTapReadback,
  compareEventRecords,
  compareEventTaps,
  optinArmVerdict,
  executeStepAction,
  runTrajectoryArm,
  compareOptInGame,
  buildOptInP0Section,
  renderOptInMarkdownReport,
} from '../../tools/m2/optin-arm.mjs';
import { getGameSteps } from '../../tools/m2/trajectories.mjs';
import { compareGameTraces } from '../../tools/m2/compare.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------------------
// Fake DOM / EventTarget harness in vm (tests the serialized in-page tap)
// ---------------------------------------------------------------------------

function createTapHarness(options = {}) {
  const ctx = vm.createContext({});
  vm.runInContext(`
    class FakeEvent {
      constructor(type, init) {
        const o = init || {};
        this.type = type;
        this.bubbles = !!o.bubbles;
        this.cancelable = !!o.cancelable;
        this.defaultPrevented = false;
        this.target = null;
        this.currentTarget = null;
        this._stopped = false;
      }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
      stopPropagation() { this._stopped = true; }
    }
    const __listeners = new WeakMap();
    class FakeEventTarget {
      constructor() { this.parentElement = null; }
      addEventListener(type, listener, opts) {
        const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
        const once = !!(opts && typeof opts === 'object' && opts.once);
        let map = __listeners.get(this);
        if (!map) { map = new Map(); __listeners.set(this, map); }
        const key = type + '|' + (capture ? '1' : '0');
        let list = map.get(key);
        if (!list) { list = []; map.set(key, list); }
        if (list.some((e) => e.listener === listener)) return;
        list.push({ listener, once });
      }
      removeEventListener(type, listener, opts) {
        const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
        const map = __listeners.get(this);
        if (!map) return;
        const key = type + '|' + (capture ? '1' : '0');
        const list = map.get(key);
        if (!list) return;
        const idx = list.findIndex((e) => e.listener === listener);
        if (idx >= 0) list.splice(idx, 1);
      }
      dispatchEvent(event) {
        event.target = this;
        const path = [];
        let cur = this;
        while (cur) { path.push(cur); cur = cur.parentElement || null; }
        const fireOne = (node, capture) => {
          const map = __listeners.get(node);
          if (!map) return;
          const key = event.type + '|' + (capture ? '1' : '0');
          const list = (map.get(key) || []).slice();
          for (const entry of list) {
            if (event._stopped) break;
            event.currentTarget = node;
            if (typeof entry.listener === 'function') entry.listener.call(node, event);
            else if (entry.listener && typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(event);
            if (entry.once) {
              const arr = map.get(key);
              if (arr) { const idx = arr.indexOf(entry); if (idx >= 0) arr.splice(idx, 1); }
            }
          }
        };
        for (let i = path.length - 1; i >= 1; i -= 1) { if (!event._stopped) fireOne(path[i], true); }
        if (!event._stopped) fireOne(this, true);
        if (!event._stopped) fireOne(this, false);
        if (event.bubbles) {
          for (let i = 1; i < path.length; i += 1) { if (event._stopped) break; fireOne(path[i], false); }
        }
        event.currentTarget = null;
        return !event.defaultPrevented;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(tag, id, parent) {
        super();
        this.nodeType = 1;
        this.tagName = String(tag).toUpperCase();
        this.nodeName = this.tagName;
        this.id = id || '';
        this.parentElement = parent || null;
        this.children = [];
        if (parent) parent.children.push(this);
      }
    }
    globalThis.Event = FakeEvent;
    globalThis.EventTarget = FakeEventTarget;
    globalThis.FakeElement = FakeElement;
  `, ctx);
  vm.runInContext(`(${String(installEventTapInPage)})(${JSON.stringify(options)});`, ctx);
  return {
    ctx,
    Event: ctx.Event,
    FakeElement: ctx.FakeElement,
    install: () => vm.runInContext(`(${String(installEventTapInPage)})(${JSON.stringify(options)});`, ctx),
    read: () => JSON.parse(JSON.stringify(vm.runInContext(`(${String(readEventTapInPage)})()`, ctx))),
    restore: () => vm.runInContext('globalThis.__m2EventTapRestore()', ctx),
  };
}

test('M343 teeth: event tap records dispatch + listener calls in order with paths, defaultPrevented and return value preserved', () => {
  const h = createTapHarness({ maxRecords: 100 });
  const root = new h.FakeElement('div', 'app', null);
  const btn = new h.FakeElement('button', 'start', root);
  const calls = [];
  root.addEventListener('click', (e) => { calls.push('root-capture'); }, true);
  btn.addEventListener('click', (e) => { calls.push('btn'); e.preventDefault(); });
  root.addEventListener('click', (e) => { calls.push('root-bubble'); });
  const ev = new h.Event('click', { bubbles: true, cancelable: true });
  const ret = btn.dispatchEvent(ev);
  assert.equal(ret, false, 'dispatchEvent return value (false when cancelable+prevented) must be preserved');
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(calls, ['root-capture', 'btn', 'root-bubble'], 'original listener order/semantics unchanged');
  const tap = h.read();
  assert.equal(tap.installed, true);
  assert.equal(tap.dropped, 0);
  assert.equal(tap.error, null);
  assert.deepEqual(tap.events.map((e) => e.order), [1, 2, 3, 4], 'orders are strictly sequential');
  assert.deepEqual(tap.events.map((e) => e.kind), ['dispatch', 'listener', 'listener', 'listener']);
  assert.deepEqual(tap.events.map((e) => e.type), ['click', 'click', 'click', 'click']);
  assert.deepEqual(tap.events.map((e) => e.target), ['button#start', 'button#start', 'button#start', 'button#start']);
  assert.deepEqual(tap.events.map((e) => e.currentTarget), ['button#start', 'div#app', 'button#start', 'div#app']);
  assert.deepEqual(tap.events.map((e) => e.defaultPrevented), [true, false, false, true], 'dispatch record reads defaultPrevented after dispatch; root-bubble sees the prevented default');
});

test('M343 teeth: event tap listener identity (remove/duplicate/handleEvent/once) and restore', () => {
  const h = createTapHarness({ maxRecords: 100 });
  const root = new h.FakeElement('div', 'app', null);
  const btn = new h.FakeElement('button', 'go', root);
  let count = 0;
  const fn = () => { count += 1; };
  btn.addEventListener('click', fn);
  btn.addEventListener('click', fn); // duplicate must not double-invoke (same wrapper passed to native add)
  btn.dispatchEvent(new h.Event('click', { bubbles: false, cancelable: true }));
  assert.equal(count, 1, 'duplicate addEventListener of the same listener fires once');
  btn.removeEventListener('click', fn);
  btn.dispatchEvent(new h.Event('click', { bubbles: false, cancelable: true }));
  assert.equal(count, 1, 'removeEventListener must remove the wrapped listener');
  const afterRemove = h.read();
  assert.equal(afterRemove.events.filter((e) => e.kind === 'listener').length, 1, 'no listener record after remove');

  const objListener = { hits: 0, handleEvent(e) { this.hits += 1; assert.equal(this, objListener); } };
  const target = new h.FakeElement('span', 'obj', root);
  target.addEventListener('custom', objListener);
  let onceHits = 0;
  target.addEventListener('once-ev', () => { onceHits += 1; }, { once: true });
  target.dispatchEvent(new h.Event('once-ev', {}));
  target.dispatchEvent(new h.Event('once-ev', {}));
  assert.equal(onceHits, 1, 'once listener fires exactly once with the wrapped listener');
  target.dispatchEvent(new h.Event('custom', {}));
  assert.equal(objListener.hits, 1, 'object listener handleEvent invoked with listener as this');

  // restore: prototype methods go back, tap reports not installed, dispatch works unrecorded
  const before = h.read().events.length;
  assert.equal(h.restore(), true);
  const restored = h.read();
  assert.equal(restored.installed, false);
  target.dispatchEvent(new h.Event('custom', {}));
  assert.equal(objListener.hits, 2, 'native dispatch still works after restore');
  assert.equal(h.read().events.length, 0, 'restored tap no longer records');
  assert.ok(before > 0);
});

test('M343 teeth: event tap is idempotent, propagates listener errors, and fails closed on truncation', () => {
  const h = createTapHarness({ maxRecords: 2 });
  const again = h.install();
  assert.equal(again.alreadyInstalled, true, 'second install must not double-wrap');
  const btn = new h.FakeElement('button', 'b', null);
  btn.addEventListener('click', () => { throw new Error('listener boom'); });
  const ev = new h.Event('click', {});
  assert.throws(() => btn.dispatchEvent(ev), /listener boom/, 'listener errors must propagate to the game');
  assert.throws(() => btn.dispatchEvent(new h.Event('click', {})), /listener boom/);
  const tap = h.read();
  assert.equal(tap.events.length, 2, 'records capped at maxRecords');
  assert.ok(tap.dropped > 0, 'overflow is counted, never silently dropped');
  assert.equal(compareEventTaps({ installed: true, dropped: 0, events: [] }, tap).reason, 'tap-truncated');
});

test('M343 teeth: event tap init script is standalone/serializable and seeds Math.random deterministically', () => {
  for (const fn of [installEventTapInPage, readEventTapInPage, readOptinReadbackInPage]) {
    const src = String(fn);
    assert.ok(!/import\s|require\(/.test(src), `${fn.name} must be self-contained`);
    new vm.Script(`(${src})`);
  }
  const initSrc = eventTapInitScriptSource({ maxRecords: 5 });
  assert.match(initSrc, /maxRecords/);
  const ctx = vm.createContext({});
  vm.runInContext(`
    const __listeners = new WeakMap();
    class FakeEventTarget {
      addEventListener() {}
      removeEventListener() {}
      dispatchEvent() { return true; }
    }
    globalThis.EventTarget = FakeEventTarget;
  `, ctx);
  vm.runInContext(initSrc, ctx);
  const tap = JSON.parse(JSON.stringify(vm.runInContext(`(${String(readEventTapInPage)})()`, ctx)));
  assert.equal(tap.installed, true);
  const emptyCmp = compareEventTaps(tap, tap);
  assert.equal(emptyCmp.pass, false, 'two empty-but-installed taps must NOT compare equal (vacuous green)');
  assert.equal(emptyCmp.reason, 'no-events');
  assert.equal(M2_FORMAL_SEED, 1592594996, 'M2 formal seed mirrors page-hooks.mjs:19 / M338 G2');

  const seedSrc = randomSeedInitScriptSource(12345);
  const ctx2 = vm.createContext({ Math });
  vm.runInContext(seedSrc, ctx2);
  const a = vm.runInContext('Math.random()', ctx2);
  vm.runInContext(seedSrc, ctx2);
  const b = vm.runInContext('Math.random()', ctx2);
  assert.equal(a, b, 'same seed yields same first value');
  assert.ok(a >= 0 && a < 1);
  assert.throws(() => randomSeedInitScriptSource('nope'), RangeError);
});

// ---------------------------------------------------------------------------
// In-page opt-in readback
// ---------------------------------------------------------------------------

test('M343 teeth: readOptinReadbackInPage reads the readback hook / manager+coordinator fallbacks without throwing', () => {
  const runIn = (setup) => {
    const ctx = vm.createContext({});
    if (setup) vm.runInContext(setup, ctx);
    return JSON.parse(JSON.stringify(vm.runInContext(`(${String(readOptinReadbackInPage)})()`, ctx)));
  };
  const empty = runIn('');
  assert.equal(empty.installed, false);
  assert.equal(empty.installError, null);

  const hooked = runIn(`globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 2 }, fallbackEventsByReason: { BRIDGE_REJECT: 1 }, stats: { l1Writes: 2 } });`);
  assert.equal(hooked.installed, true);
  assert.equal(hooked.source, 'readback-hook');
  assert.deepEqual(hooked.tierCounts, { l1: 2 });
  assert.deepEqual(hooked.fallbackEventsByReason, { BRIDGE_REJECT: 1 });

  const managerOnly = runIn(`globalThis.__auditOptInManager = { getStats: () => ({ tierCounts: { l1: 5 }, l1Writes: 5 }) };`);
  assert.equal(managerOnly.source, 'manager-getStats');
  assert.equal(managerOnly.installed, true);
  assert.deepEqual(managerOnly.tierCounts, { l1: 5 });
  assert.equal(managerOnly.fallbackEventsByReason, null);

  const withCoord = runIn(`
    globalThis.__auditOptInManager = { getStats: () => ({ tierCounts: { l1: 5 } }) };
    globalThis.__auditCircuitCoordinator = { getStats: () => ({ fallbackEventsByReason: { CIRCUIT_OPEN: 2 } }) };
  `);
  assert.deepEqual(withCoord.tierCounts, { l1: 5 });
  assert.deepEqual(withCoord.fallbackEventsByReason, { CIRCUIT_OPEN: 2 });

  // Real UnifiedCircuitCoordinator shape: snapshot() (no getStats), with
  // manager.getStats() returning runtimeTierCounts=null.
  const withSnapshotCoord = runIn(`
    globalThis.__auditOptInManager = { getStats: () => ({ tierCounts: null, l1Writes: 5 }) };
    globalThis.__auditCircuitCoordinator = { snapshot: () => ({ fallbackEventsByReason: { CIRCUIT_OPEN: 1 }, metrics: { tierCounts: { l1: 3 } } }) };
  `);
  assert.equal(withSnapshotCoord.source, 'manager-getStats');
  assert.equal(withSnapshotCoord.installed, true);
  assert.deepEqual(withSnapshotCoord.tierCounts, { l1: 3 }, 'coordinator snapshot() fills tierCounts when manager runtimeTierCounts is null');
  assert.deepEqual(withSnapshotCoord.fallbackEventsByReason, { CIRCUIT_OPEN: 1 });
  assert.equal(optinArmVerdict('opt-in', withSnapshotCoord).ok, true);

  const snapshotCoordOnly = runIn(`
    globalThis.__auditUnifiedCircuitCoordinator = { snapshot: () => ({ fallbackEventsByReason: { CIRCUIT_OPEN: 0, BRIDGE_REJECT: 2 }, metrics: { tierCounts: { l1: 4, l2: 1, l3: 0 } } }) };
  `);
  assert.equal(snapshotCoordOnly.source, 'circuit-coordinator');
  assert.equal(snapshotCoordOnly.installed, true);
  assert.deepEqual(snapshotCoordOnly.tierCounts, { l1: 4, l2: 1, l3: 0 });
  assert.deepEqual(snapshotCoordOnly.fallbackEventsByReason, { CIRCUIT_OPEN: 0, BRIDGE_REJECT: 2 });
  assert.equal(optinArmVerdict('opt-in', snapshotCoordOnly).ok, true);

  const coordDirectMapOnly = runIn(`globalThis.__auditCircuitCoordinator = { fallbackEventsByReason: { CIRCUIT_OPEN: 0 } };`);
  assert.deepEqual(coordDirectMapOnly.fallbackEventsByReason, { CIRCUIT_OPEN: 0 });
  assert.equal(coordDirectMapOnly.tierCounts, null);
  assert.equal(optinArmVerdict('opt-in', coordDirectMapOnly).ok, false, 'coord-only without tierCounts still fails closed');

  const errored = runIn(`globalThis.__auditOptinInstallError = 'install failed'; globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 1 }, fallbackEventsByReason: { OTHER: 0 } });`);
  assert.equal(errored.installError, 'install failed');

  const throwing = runIn(`globalThis.__auditOptinReadback = () => { throw new Error('readback boom'); };`);
  assert.equal(throwing.installed, false);
  assert.match(throwing.installError, /readback boom/);
});

// ---------------------------------------------------------------------------
// Event normalization / comparison
// ---------------------------------------------------------------------------

function rec(order, overrides = {}) {
  return {
    order,
    kind: 'listener',
    type: 'click',
    target: 'button#start',
    currentTarget: 'button#start',
    defaultPrevented: false,
    ...overrides,
  };
}

test('M343 teeth: normalizeEventRecord rejects malformed/edge inputs fail-closed and accepts null-prototype + snake_case aliases', () => {
  const ok = normalizeEventRecord(rec(1), 0);
  assert.equal(ok.invalid, false);
  assert.deepEqual(ok.problems, []);

  const nullProto = Object.create(null);
  nullProto.order = 2;
  nullProto.kind = 'dispatch';
  nullProto.type = 'input';
  nullProto.target = 'div#app';
  nullProto.currentTarget = 'div#app';
  nullProto.defaultPrevented = true;
  const np = normalizeEventRecord(nullProto, 0);
  assert.equal(np.invalid, false);
  assert.equal(np.defaultPrevented, true);

  const aliased = normalizeEventRecord({
    order: 1, kind: 'listener', type: 'click', target: 'button#a', current_target: 'div#root', default_prevented: true,
  }, 0);
  assert.equal(aliased.invalid, false);
  assert.equal(aliased.currentTarget, 'div#root');
  assert.equal(aliased.defaultPrevented, true);
  // canonical key wins over alias when both are present
  const both = normalizeEventRecord({
    order: 1, kind: 'listener', type: 'click', target: 'button#a', currentTarget: 'div#canonical', current_target: 'div#alias', defaultPrevented: false, default_prevented: true,
  }, 0);
  assert.equal(both.currentTarget, 'div#canonical');
  assert.equal(both.defaultPrevented, false);

  // prototype-inherited fields are never read (non-plain prototype is rejected outright, fail-closed)
  const inherited = Object.create({ type: 'click', target: 'x', currentTarget: 'y', defaultPrevented: false });
  inherited.order = 1;
  inherited.kind = 'listener';
  const inh = normalizeEventRecord(inherited, 0);
  assert.equal(inh.invalid, true);
  assert.ok(inh.problems.includes('record-not-object'));
  // missing own fields on a plain object are reported field-by-field
  const missingFields = normalizeEventRecord({ order: 1, kind: 'listener' }, 0);
  assert.equal(missingFields.invalid, true);
  assert.ok(missingFields.problems.includes('type-missing'));
  assert.ok(missingFields.problems.includes('target-missing'));
  assert.ok(missingFields.problems.includes('currentTarget-missing'));
  assert.ok(missingFields.problems.includes('defaultPrevented-missing'));

  // throwing getter is caught and invalid
  const throwing = { order: 1, kind: 'listener', target: 'x', currentTarget: 'y', defaultPrevented: false };
  Object.defineProperty(throwing, 'type', { enumerable: true, get() { throw new Error('getter boom'); } });
  const th = normalizeEventRecord(throwing, 0);
  assert.equal(th.invalid, true);
  assert.ok(th.problems.includes('type-getter-threw'));

  for (const badOrder of [0, -1, -0, NaN, Infinity, -Infinity, 1.5, '1', null]) {
    const r = normalizeEventRecord(rec(badOrder), 0);
    assert.equal(r.invalid, true, `order ${String(badOrder)} must be invalid`);
  }
  assert.equal(normalizeEventRecord(rec(1, { defaultPrevented: 'true' }), 0).invalid, true, 'defaultPrevented is boolean-only');
  assert.equal(normalizeEventRecord(rec(1, { defaultPrevented: 1 }), 0).invalid, true);
  assert.equal(normalizeEventRecord(rec(1, { kind: 'other' }), 0).invalid, true);
  assert.equal(normalizeEventRecord(rec(1, { type: '' }), 0).invalid, true);
  assert.equal(normalizeEventRecord(rec(1, { target: '' }), 0).invalid, true);
  assert.equal(normalizeEventRecord(null, 0).invalid, true);
  assert.equal(normalizeEventRecord(undefined, 0).invalid, true);
  assert.equal(normalizeEventRecord([], 0).invalid, true);
  assert.equal(normalizeEventRecord('click', 0).invalid, true);
});

test('M343 teeth: normalizeEventRecords / normalizeEventTapReadback fail closed on duplicates, wrong types and missing fields', () => {
  assert.equal(normalizeEventRecords(null).ok, false);
  assert.equal(normalizeEventRecords('x').ok, false);
  assert.equal(normalizeEventRecords([rec(1), rec(1)]).ok, false, 'duplicate order must fail closed');
  assert.ok(normalizeEventRecords([rec(1), rec(1)]).problems.some((p) => p.includes('duplicate-order')));
  assert.equal(normalizeEventRecords([rec(2), rec(1)]).ok, true);
  assert.deepEqual(normalizeEventRecords([rec(2), rec(1)]).records.map((r) => r.order), [1, 2], 'records sort by order');
  assert.equal(normalizeEventRecords([rec(1), rec(2, { type: '' })]).ok, false);

  assert.equal(normalizeEventTapReadback(null).usable, false);
  assert.equal(normalizeEventTapReadback(undefined).usable, false);
  assert.equal(normalizeEventTapReadback({ installed: false, events: [] }).usable, false);
  assert.equal(normalizeEventTapReadback({ installed: true, events: [], dropped: 0 }).usable, true);
  assert.equal(normalizeEventTapReadback({ installed: true, events: [], dropped: 2 }).usable, false);
  assert.equal(normalizeEventTapReadback({ installed: true, events: [], dropped: -1 }).usable, false);
  assert.equal(normalizeEventTapReadback({ installed: true, events: [{}, rec(1)] }).usable, false);
  assert.equal(normalizeEventTapReadback({ installed: true, dropped: 0 }).usable, false, 'missing events fails closed');
  assert.equal(normalizeEventTapReadback({ installed: 'true', events: [], dropped: 0 }).usable, false, 'installed is boolean-only');
  assert.equal(normalizeEventTapReadback({ installed: true, events: [], dropped: 0, error: 'tap boom' }).usable, false);
  assert.equal(normalizeEventTapReadback([rec(1)]).usable, true, 'array shorthand means installed tap');
  const np = Object.assign(Object.create(null), { installed: true, events: Object.assign(Object.create(null), {}), dropped: 0 });
  np.events = [Object.assign(Object.create(null), rec(1))];
  assert.equal(normalizeEventTapReadback(np).usable, true, 'null-prototype readback accepted');

  const getterBoom = { installed: true, dropped: 0, events: [] };
  Object.defineProperty(getterBoom, 'installed', { enumerable: true, get() { throw new Error('boom'); } });
  const g = normalizeEventTapReadback(getterBoom);
  assert.equal(g.usable, false);
  assert.ok(g.problems.includes('installed-getter-threw'));
});

test('M343 teeth: compareEventRecords/compareEventTaps are order-sensitive and report field-level mismatches', () => {
  const base = [rec(1), rec(2, { kind: 'dispatch', defaultPrevented: true })];
  assert.equal(compareEventRecords(base, base.map((r) => ({ ...r }))).pass, true);
  assert.equal(compareEventRecords([rec(2), rec(1)], [rec(1), rec(2)]).pass, true, 'order field defines sequence, not array order');

  for (const [field, value] of [['type', 'input'], ['target', 'button#other'], ['currentTarget', 'div#root'], ['defaultPrevented', false], ['kind', 'listener']]) {
    const actual = [rec(1), rec(2, { kind: 'dispatch', defaultPrevented: true })];
    actual[1] = { ...actual[1], [field]: value };
    const res = compareEventRecords(base, actual);
    assert.equal(res.pass, false, `${field} difference must fail`);
    assert.equal(res.mismatches[0].index, 1);
    assert.match(res.mismatches[0].reason, new RegExp(`event-record-mismatch at ${field}`));
    assert.equal(res.mismatches[0].field, undefined, 'mismatch shape stays compareP0Traces-like');
  }

  const extra = compareEventRecords([rec(1)], [rec(1), rec(2)]);
  assert.equal(extra.pass, false);
  assert.match(extra.mismatches[0].reason, /extra-candidate-event/);
  const missing = compareEventRecords([rec(1), rec(2)], [rec(1)]);
  assert.equal(missing.pass, false);
  assert.match(missing.mismatches[0].reason, /missing-candidate-event/);

  const invalidActual = compareEventRecords([rec(1)], [{ ...rec(1), defaultPrevented: 'no' }]);
  assert.equal(invalidActual.pass, false);
  assert.match(invalidActual.reason, /invalid-actual-records/);
  assert.equal(compareEventRecords([rec(1), rec(1)], [rec(1), rec(1)]).pass, false, 'duplicate orders fail closed');

  const capped = compareEventRecords([rec(1), rec(2), rec(3)], [rec(1, { type: 'a' }), rec(2, { type: 'a' }), rec(3, { type: 'a' })], { maxDiffs: 1 });
  assert.equal(capped.pass, false);
  assert.equal(capped.mismatches.length, 1);
  assert.equal(capped.totalMismatches, 3);
  assert.equal(capped.truncated, true);

  const tapA = { installed: true, dropped: 0, events: [rec(1)] };
  assert.equal(compareEventTaps(tapA, { installed: true, dropped: 0, events: [rec(1)] }).pass, true);
  assert.equal(compareEventTaps(tapA, tapA).expected.eventCount, 1);
  assert.equal(compareEventTaps(null, tapA).pass, false);
  assert.equal(compareEventTaps(null, tapA).reason, 'missing-tap');
  assert.equal(compareEventTaps(tapA, { installed: false, events: [] }).reason, 'missing-tap');
  assert.equal(compareEventTaps(tapA, { installed: true, dropped: 1, events: [rec(1)] }).reason, 'tap-truncated');
  assert.equal(compareEventTaps({ installed: true, dropped: 0, events: [], error: 'boom' }, tapA).reason, 'tap-error');
  const mismatch = compareEventTaps(tapA, { installed: true, dropped: 0, events: [rec(1, { type: 'submit' })] });
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.reason, 'event-sequence-mismatch');
  assert.equal(mismatch.totalMismatches, 1);
});

test('M343 teeth: same event multiset dispatched in a different order must fail (order position is the sequence)', () => {
  const expected = [rec(1, { type: 'click' }), rec(2, { type: 'input', kind: 'dispatch' })];
  const swapped = [rec(1, { type: 'input', kind: 'dispatch' }), rec(2, { type: 'click' })];
  const res = compareEventRecords(expected, swapped);
  assert.equal(res.pass, false, 'same events in a different order must fail');
  assert.equal(res.matchedCount, 0);
  assert.equal(res.totalMismatches, 2);
  assert.equal(res.mismatches[0].index, 0);
  assert.match(res.mismatches[0].reason, /event-record-mismatch at (type|kind)/);
  assert.equal(res.reason, 'event-sequence-mismatch');

  // equal lengths, every compared field position swapped
  const a = [rec(1, { target: 'button#a' }), rec(2, { target: 'button#b' })];
  const b = [rec(1, { target: 'button#b' }), rec(2, { target: 'button#a' })];
  const pos = compareEventRecords(a, b);
  assert.equal(pos.pass, false);
  assert.equal(pos.totalMismatches, 2);
  assert.equal(pos.mismatches[0].index, 0);
  assert.match(pos.mismatches[0].reason, /at target/);

  // tap-level comparison is order-sensitive too
  const tapRes = compareEventTaps(
    { installed: true, dropped: 0, events: expected },
    { installed: true, dropped: 0, events: swapped },
  );
  assert.equal(tapRes.pass, false);
  assert.equal(tapRes.reason, 'event-sequence-mismatch');
  // control: same multiset in the same order passes; array order is normalized by `order`
  assert.equal(compareEventRecords(expected, expected.map((r) => ({ ...r }))).pass, true);
  assert.equal(compareEventRecords(expected, [expected[1], expected[0]]).pass, true);
});

// ---------------------------------------------------------------------------
// optinArmVerdict
// ---------------------------------------------------------------------------

function goodReadback(overrides = {}) {
  return {
    installed: true,
    installError: null,
    tierCounts: { l1: 3, l2: 0, l3: 0, kernelSteps: 0, measureTextCalls: 0 },
    fallbackEventsByReason: { BRIDGE_REJECT: 0, CIRCUIT_OPEN: 0 },
    stats: { l1Writes: 3, nested: { a: 1 } },
    ...overrides,
  };
}

test('M343 teeth: optinArmVerdict fails closed on missing/partial/garbled stats and returns fresh sorted copies', () => {
  assert.equal(optinArmVerdict('native', null).installStatus, 'not-applicable');
  assert.equal(optinArmVerdict('native', null).ok, true);
  assert.equal(optinArmVerdict('native-again', null).ok, true);
  assert.equal(optinArmVerdict('wat', null).ok, false);
  assert.equal(optinArmVerdict('wat', null).installStatus, 'unknown-arm');

  assert.equal(optinArmVerdict('opt-in', null).installStatus, 'missing-stats');
  assert.equal(optinArmVerdict('opt-in', null).ok, false);
  assert.equal(optinArmVerdict('opt-in', undefined).installStatus, 'missing-stats');
  assert.equal(optinArmVerdict('opt-in', { installed: false, tierCounts: { l1: 1 }, fallbackEventsByReason: { OTHER: 0 } }).installStatus, 'missing-stats');
  assert.equal(optinArmVerdict('opt-in', goodReadback({ installError: 'boom' })).installStatus, 'install-error');
  assert.equal(optinArmVerdict('opt-in', goodReadback({ installError: 'boom' })).ok, false);
  assert.equal(optinArmVerdict('opt-in', goodReadback({ installError: 42 })).installStatus, 'install-error');

  const missingTier = optinArmVerdict('opt-in', goodReadback({ tierCounts: undefined }));
  assert.equal(missingTier.installStatus, 'invalid-stats');
  assert.ok(missingTier.problems.some((p) => p.startsWith('tierCounts:')));
  const missingFallback = optinArmVerdict('opt-in', goodReadback({ fallbackEventsByReason: undefined }));
  assert.equal(missingFallback.installStatus, 'invalid-stats');
  assert.ok(missingFallback.problems.some((p) => p.startsWith('fallbackEventsByReason:')));

  for (const badTier of [{}, { l1: -1 }, { l1: NaN }, { l1: Infinity }, { l1: '3' }, { l1: 1.5 }, { __proto__: null, l1: 1 }, [1, 2], 'x']) {
    const v = optinArmVerdict('opt-in', goodReadback({ tierCounts: badTier }));
    if (badTier && typeof badTier === 'object' && !Array.isArray(badTier) && Object.keys(badTier).length === 1 && Object.values(badTier)[0] === 1) {
      // { __proto__: null, l1: 1 } is a valid null-prototype count map {l1:1}
      assert.equal(v.ok, true);
    } else {
      assert.equal(v.ok, false, `tierCounts ${JSON.stringify(badTier)} must fail closed`);
      assert.equal(v.installStatus, 'invalid-stats');
    }
  }
  for (const badFb of [{}, { CIRCUIT_OPEN: -1 }, { CIRCUIT_OPEN: NaN }, { CIRCUIT_OPEN: '0' }, null]) {
    const v = optinArmVerdict('opt-in', goodReadback({ fallbackEventsByReason: badFb }));
    assert.equal(v.ok, false, `fallbackEventsByReason ${JSON.stringify(badFb)} must fail closed`);
  }

  const getterBoom = goodReadback();
  Object.defineProperty(getterBoom, 'tierCounts', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(optinArmVerdict('opt-in', getterBoom).ok, false);
  assert.ok(optinArmVerdict('opt-in', getterBoom).problems.some((p) => p.includes('getter-threw')));

  const input = goodReadback();
  const verdict = optinArmVerdict('opt-in', input);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.installStatus, 'installed');
  assert.deepEqual(Object.keys(verdict.tierCounts), ['kernelSteps', 'l1', 'l2', 'l3', 'measureTextCalls'], 'returned map is sorted copy');
  assert.notEqual(verdict.tierCounts, input.tierCounts, 'returned map is a fresh copy, not the input reference');
  assert.equal(Object.isFrozen(verdict.tierCounts), true, 'returned map is frozen (cannot mutate input through it)');
  assert.equal(Object.isFrozen(verdict), true);
  assert.equal(input.tierCounts.l1, 3);
  assert.equal(optinArmVerdict('opt-in', input).tierCounts.l1, 3);

  const snake = optinArmVerdict('opt-in', { installed: true, tier_counts: { l1: 1 }, fallback_events_by_reason: { OTHER: 0 } });
  assert.equal(snake.ok, true, 'snake_case readback aliases accepted');
  const np = Object.create(null);
  np.installed = true;
  np.tierCounts = Object.create(null);
  np.tierCounts.l1 = 2;
  np.fallbackEventsByReason = Object.create(null);
  np.fallbackEventsByReason.OTHER = 0;
  assert.equal(optinArmVerdict('opt-in', np).ok, true, 'null-prototype readback accepted');
});

// ---------------------------------------------------------------------------
// ARM helpers + shared trajectory driver
// ---------------------------------------------------------------------------

function tinyGame(overrides = {}) {
  return {
    id: 'clash-royale',
    entry: 'game.html',
    readySelector: '#screen-title',
    probes: ['screens'],
    screenSelectors: ['#screen-title'],
    genericSelectors: [],
    steps: [
      { name: 's0', action: 'waitFor', expect: '#screen-title' },
      { name: 's1', action: 'click', selector: '#start' },
      { name: 's2', action: 'hover', selector: '#start' },
      { name: 's3', action: 'pressKey', key: 'Escape' },
      { name: 's4', action: 'waitMs', ms: 99999 },
    ],
    ...overrides,
  };
}

function fakeBrowserFor(handlers = {}) {
  const log = [];
  const browser = {
    async newContext(opts) {
      log.push({ op: 'newContext', opts });
      const page = {
        listeners: {},
        initScripts: [],
        on(event, handler) { (this.listeners[event] || (this.listeners[event] = [])).push(handler); },
        emit(event, arg) { for (const h of this.listeners[event] || []) h(arg); },
        async addInitScript(script) { this.initScripts.push(String(script)); log.push({ op: 'addInitScript' }); },
        async goto(url, options) { log.push({ op: 'goto', url, options }); if (handlers.gotoThrow) throw new Error(handlers.gotoThrow); },
        async waitForTimeout(ms) { log.push({ op: 'waitForTimeout', ms }); },
        async waitForSelector(sel, opts) { log.push({ op: 'waitForSelector', sel, state: opts && opts.state }); },
        locator(sel) {
          return {
            first: () => ({
              async click(o) { log.push({ op: 'click', sel, force: o && o.force }); if (handlers.clickThrow) throw new Error(handlers.clickThrow); },
              async hover() { log.push({ op: 'hover', sel }); },
            }),
          };
        },
        keyboard: { async press(key) { log.push({ op: 'pressKey', key }); } },
        mouse: { async move(x, y) { log.push({ op: 'mouseMove', x, y }); } },
        async evaluate(fn, arg) {
          const name = fn && fn.name ? fn.name : '(anonymous)';
          log.push({ op: 'evaluate', name, arg: arg === undefined ? null : JSON.parse(JSON.stringify(arg)) });
          if (typeof handlers.evaluate === 'function') {
            const out = await handlers.evaluate(name, arg, page);
            if (out !== undefined) return out;
          }
          if (name === 'settleWaitInPage') return { settledAt: 1, timedOut: false, timedOutCount: 0 };
          if (name === 'seekInfiniteInPage') return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
          if (name === 'resumeInfiniteInPage') return 0;
          if (name === 'evaluateSnapshotInPage') return { root: { node: 'element', tag: 'div', id: 'app', attrs: {}, children: [] }, screens: {}, probes: {} };
          if (name === 'readEventTapInPage') {
            if (!page.initScripts.some((s) => s.includes('__m2EventTapState'))) {
              return { installed: false, version: null, order: 0, dropped: 0, events: [], error: 'event tap not installed' };
            }
            return { installed: true, version: 'm2-event-tap/1', order: 0, dropped: 0, events: [], error: null };
          }
          if (name === 'readOptinReadbackInPage') return { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null };
          throw new Error(`unexpected evaluate ${name}`);
        },
      };
      return {
        page,
        async newPage() { log.push({ op: 'newPage' }); return page; },
        async close() { log.push({ op: 'contextClose' }); },
      };
    },
  };
  return { browser, log };
}

test('M343 teeth: armProfile canonicalizes aliases and marks only opt-in arms as bundle-injecting', () => {
  assert.deepEqual([...OPTIN_DUAL_ARMS], ['native', 'opt-in', 'opt-in-again', 'native-again']);
  assert.equal(canonicalArmName('optin'), 'opt-in');
  assert.equal(canonicalArmName('opt_in'), 'opt-in');
  assert.equal(canonicalArmName('native_again'), 'native-again');
  assert.equal(canonicalArmName('audit'), 'opt-in');
  assert.equal(canonicalArmName('wat'), null);
  assert.equal(armProfile('native').injectOptInBundle, false);
  assert.equal(armProfile('native-again').injectOptInBundle, false);
  assert.equal(armProfile('opt-in').injectOptInBundle, true);
  assert.equal(armProfile('opt-in-again').injectOptInBundle, true);
  assert.equal(armProfile('opt-in').role, 'opt-in');
  assert.throws(() => armProfile('nope'), RangeError);
});

test('M343 teeth: runTrajectoryArm rejects missing inputs and fails closed when the opt-in arm has no bundle', async () => {
  const { browser } = fakeBrowserFor();
  await assert.rejects(() => runTrajectoryArm({}), RangeError);
  await assert.rejects(() => runTrajectoryArm({ arm: 'native', game: tinyGame(), browser: {}, payload: {} }), TypeError);
  await assert.rejects(() => runTrajectoryArm({ arm: 'wat', game: tinyGame(), browser, payload: {} }), RangeError);

  const payload = {
    snapshotScript: 'function snapshotInPage(){return {};}',
    serverUrl: 'http://127.0.0.1:1',
    bundleScript: null,
  };
  const trace = await runTrajectoryArm({ arm: 'opt-in', game: tinyGame(), browser, payload });
  assert.equal(trace.completedArm, false);
  assert.equal(trace.steps.length, 0);
  assert.match(trace.flowError, /bundleScript/);
  assert.equal(trace.installStatus, 'missing-stats');
  assert.equal(trace.optInArmOk, false);
  assert.equal(trace.eventTap.installed, false);
  assert.match(trace.eventTap.error, /event tap not installed/);
  // native arm with the same payload (no bundle needed) completes its trajectory
  const nativeTrace = await runTrajectoryArm({ arm: 'native', game: tinyGame(), browser, payload });
  assert.equal(nativeTrace.flowError, null);
  assert.equal(nativeTrace.steps.length, 5);
  assert.equal(nativeTrace.completedArm, true);
  assert.equal(nativeTrace.steps[4].action, 'waitMs');
  assert.equal(nativeTrace.installStatus, 'not-applicable');
});

test('M343 teeth: executeStepAction shares the remote-worker semantics (waitFor attached, force, waitMs cap, unknown action)', async () => {
  const calls = [];
  const page = {
    async waitForTimeout(ms) { calls.push(['waitForTimeout', ms]); },
    async waitForSelector(sel, opts) { calls.push(['waitForSelector', sel, opts]); },
    locator(sel) {
      return {
        first: () => ({
          async click(o) { calls.push(['click', sel, o]); },
          async hover(o) { calls.push(['hover', sel, o]); },
        }),
      };
    },
    keyboard: { async press(key) { calls.push(['press', key]); } },
    mouse: { async move(x, y) { calls.push(['move', x, y]); } },
  };
  await executeStepAction(page, { action: 'waitMs', ms: 99999 });
  await executeStepAction(page, { action: 'click', selector: '#a', force: true, waitFor: 'html.in-game' });
  await executeStepAction(page, { action: 'hover', selector: '#b' });
  await executeStepAction(page, { action: 'pressKey', key: 'Escape' });
  await executeStepAction(page, { action: 'mouseMove' });
  await executeStepAction(page, { action: 'waitFor', expect: '#ready' });
  assert.deepEqual(calls[0], ['waitForTimeout', 5000], 'waitMs caps at 5000ms like remote-worker');
  assert.deepEqual(calls[1][0], 'click');
  assert.equal(calls[1][2].force, true);
  assert.deepEqual(calls[2], ['waitForSelector', 'html.in-game', { state: 'attached', timeout: 20000 }]);
  assert.deepEqual(calls[3][0], 'hover');
  assert.deepEqual(calls[4], ['press', 'Escape']);
  assert.deepEqual(calls[5], ['move', 0, 0]);
  assert.deepEqual(calls[6], ['waitForSelector', '#ready', { state: 'visible', timeout: 20000 }]);
  await assert.rejects(() => executeStepAction(page, { action: 'wat' }), /unknown action wat/);
});

test('M343 teeth: evaluateSnapshotInPage delegates to the installed __m2SnapshotFn and fails closed when absent', () => {
  const ctx = vm.createContext({});
  assert.throws(() => vm.runInContext(`(${String(evaluateSnapshotInPage)})({})`, ctx), /snapshot function not installed/);
  ctx.__m2SnapshotFn = (spec) => ({ echoed: spec.rootSelector, version: 'm2-snapshot/1' });
  const out = vm.runInContext(`(${String(evaluateSnapshotInPage)})({rootSelector: 'body'})`, ctx);
  assert.deepEqual(out, { echoed: 'body', version: 'm2-snapshot/1' });
});

test('M343 teeth: runTrajectoryArm records pageErrors with the step they occurred in and isolates flowErrors', async () => {
  const { browser, log } = fakeBrowserFor({
    clickThrow: 'click timeout',
  });
  const payload = {
    snapshotScript: 'function snapshotInPage(){return {};}',
    serverUrl: 'http://127.0.0.1:1',
    bundleScript: 'globalThis.__x = 1;',
  };
  const trace = await runTrajectoryArm({ arm: 'opt-in', game: tinyGame(), browser, payload });
  assert.equal(trace.completedArm, true, 'a step failure does not abort the trajectory');
  const bad = trace.steps[1];
  assert.equal(bad.name, 's1');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.message, 'click timeout');
  assert.equal(trace.steps[0].ok, true);
  assert.equal(trace.steps[2].ok, true);
  assert.ok(log.some((e) => e.op === 'contextClose'), 'context always closed');

  const { browser: gotoFail } = fakeBrowserFor({ gotoThrow: 'goto exploded' });
  const flow = await runTrajectoryArm({ arm: 'native', game: tinyGame(), browser: gotoFail, payload: { ...payload, bundleScript: null } });
  assert.match(flow.flowError, /goto exploded/);
  assert.equal(flow.completedArm, false);
  assert.equal(flow.steps.length, 0);
  assert.deepEqual(flow.pageErrors, []);
});

// ---------------------------------------------------------------------------
// P0 section (aligned with tools/m2/compare.mjs)
// ---------------------------------------------------------------------------

function defaultTap(overrides = {}) {
  return {
    installed: true,
    version: 'm2-event-tap/1',
    order: 2,
    dropped: 0,
    error: null,
    events: [
      { order: 1, kind: 'dispatch', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: false },
      { order: 2, kind: 'listener', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: true },
    ],
    ...overrides,
  };
}

function traceFor(gameId, arm, opts = {}) {
  const isOptIn = arm === OPTIN || arm === ARM_OPTIN_AGAIN;
  const steps = opts.steps !== undefined ? opts.steps : [{
    index: 0,
    name: 's0',
    action: 'waitMs',
    ok: true,
    snapshot: {
      root: {
        node: 'element',
        tag: 'div',
        id: 'app',
        attrs: { class: opts.cls || 'a' },
        rect: { x: 0, y: opts.rectY === undefined ? 10 : opts.rectY, width: 100, height: 50 },
        children: opts.children || [{ node: 'text', text: opts.text || 'hi' }],
      },
      screens: {},
      probes: opts.probes || {},
    },
  }];
  return {
    gameId,
    arm,
    steps,
    pageErrors: opts.pageErrors || [],
    consoleErrors: opts.consoleErrors || [],
    flowError: opts.flowError === undefined ? null : opts.flowError,
    completedArm: opts.completedArm === undefined ? true : opts.completedArm,
    expectedSteps: opts.expectedSteps === undefined ? steps.length : opts.expectedSteps,
    eventTap: opts.eventTap !== undefined ? opts.eventTap : defaultTap(),
    optInReadback: opts.optInReadback !== undefined
      ? opts.optInReadback
      : (isOptIn ? goodReadback() : { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null }),
  };
}

const OPTIN = ARM_OPTIN;
const INJECTED = Object.freeze({ status: 'injected', ok: true });

function fourTraces(gameId = 'clash-royale', overrides = {}) {
  return [
    traceFor(gameId, ARM_NATIVE, overrides.native || {}),
    traceFor(gameId, ARM_OPTIN, overrides.optIn || {}),
    traceFor(gameId, ARM_OPTIN_AGAIN, overrides.optInAgain || {}),
    traceFor(gameId, ARM_NATIVE_AGAIN, overrides.nativeAgain || {}),
  ];
}

test('M343 teeth: buildOptInP0Section passes only when all four arms agree on snapshots, events, install and pageErrors', () => {
  const input = { rawTraces: fourTraces(), games: ['clash-royale'], environment: { fake: true }, generatedAt: '2026-12-26T00:00:00.000Z', bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) } };
  const before = JSON.stringify(input);
  const report = buildOptInP0Section(input);
  assert.equal(JSON.stringify(input), before, 'input traces must not be mutated');
  assert.equal(report.schemaVersion, OPTIN_P0_SCHEMA_VERSION);
  assert.equal(report.ok, true);
  assert.equal(report.stats.games, 1);
  assert.equal(report.stats.p0PassedGames, 1);
  assert.equal(report.stats.allP0Passed, true);
  assert.equal(report.stats.allOptInInstalled, true);
  assert.equal(report.stats.allEventsMatched, true);
  assert.equal(report.stats.allPageErrorsZero, true);
  assert.equal(report.bundleInjectionOk, true);
  assert.equal(report.bundleInjectionGate, null);
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  assert.equal(report.p0Projection.partialProjection, true);
  assert.equal(report.p0Projection.evidenceGateOk, true);
  const projSnap = report.p0Projection.snapshot;
  assert.equal(projSnap.compared, 1);
  assert.equal(projSnap.passed, 1);
  assert.equal(projSnap.onlyReference, null, 'onlyReference is unmeasured (null), not a hardcoded 0');
  assert.equal(projSnap.onlyAdapted, null, 'onlyAdapted is unmeasured (null), not a hardcoded 0');
  assert.equal(projSnap.onlyReferenceMeasured, false);
  assert.equal(projSnap.onlyAdaptedMeasured, false);
  assert.equal(projSnap.truncated, 0);
  assert.deepEqual(projSnap.truncatedGames, []);
  assert.equal(projSnap.ignoreRects, false);
  assert.equal(report.p0Projection.events.compared, 1);
  assert.equal(report.p0Projection.events.passed, 1);
  assert.equal(report.p0Projection.events.truncated, 0);
  assert.equal(report.p0Projection.pageErrors.pageErrorsTotal, 0);
  assert.equal(report.p0Projection.pageErrors.coversAllNineGames, false);
  assert.deepEqual(report.p0Projection.pageErrors.unmeasuredFields, ['nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes']);
  assert.equal(report.p0Projection.pageErrors.perGame[0].nonFavicon404, null);
  assert.equal(report.p0Projection.pageErrors.perGame[0].unhandledRejections, null);
  assert.equal(report.p0Projection.pageErrors.perGame[0].whiteScreens, null);
  assert.equal(report.p0Projection.pageErrors.perGame[0].crashes, null);
  const g = report.gameResults[0];
  assert.equal(g.p0Pass, true);
  assert.equal(g.optInMatchesNative, true);
  assert.equal(g.optInMatchesNativeAgain, true);
  assert.equal(g.nativeDeterministic, true);
  assert.equal(g.optInDeterministic, true);
  assert.equal(g.optInInstall.installStatus, 'installed');
  assert.deepEqual(g.optInStats.tierCounts, goodReadback().tierCounts);
  assert.deepEqual(g.optInStats.fallbackEventsByReason, goodReadback().fallbackEventsByReason);
  assert.equal(g.eventComparison.pass, true);
  assert.equal(g.eventComparison.totalReference, 2);
  assert.equal(g.firstDivergentStep, null);
  // returned report is frozen and it is a copy (mutating it throws / does not touch inputs)
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(g.optInStats.tierCounts), true);
});

test('M343 teeth: buildOptInP0Section fails closed on missing traces, duplicate keys, flowError, failed steps and install failures', () => {
  // missing opt-in trace
  const missing = buildOptInP0Section({ rawTraces: fourTraces().filter((t) => t.arm !== ARM_OPTIN), games: ['clash-royale'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.stats.p0PassedGames, 0);
  assert.match(missing.gameResults[0].error, /missing trace/);
  assert.equal(missing.gameResults[0].p0Pass, false);

  // duplicate trace key: last one would hide a divergence, so the section fails
  const dupTraces = fourTraces();
  dupTraces.push(traceFor('clash-royale', ARM_NATIVE, { cls: 'divergent' }));
  const dup = buildOptInP0Section({ rawTraces: dupTraces, games: ['clash-royale'] });
  assert.equal(dup.ok, false);
  assert.deepEqual(dup.stats.duplicateTraceKeys, ['clash-royale::native']);
  assert.equal(dup.gameResults[0].p0Pass, false);
  assert.ok(dup.gameResults[0].duplicateTraceKeys !== undefined || dup.gameResults[0].duplicateArms.includes('native'));

  // flowError on one arm breaks determinism/agreement even with equal steps
  const flow = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { optInAgain: { flowError: 'goto died', steps: [] } }),
    games: ['clash-royale'],
  });
  assert.equal(flow.ok, false);
  const fg = flow.gameResults[0];
  assert.equal(fg.optInDeterministic, false);
  assert.equal(fg.p0Pass, false);
  assert.ok(fg.missingArms.includes('optInAgain'));
  assert.equal(fg.missingReasons.optInAgain, 'flow-error');

  // step ok=false mismatch breaks agreement
  const failedStep = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      optIn: { steps: [{ index: 0, name: 's0', action: 'click', ok: false, error: { message: 'click timeout' }, snapshot: { root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: 'hi' }] }, screens: {}, probes: {} } }] },
    }),
    games: ['clash-royale'],
  });
  assert.equal(failedStep.ok, false);
  assert.equal(failedStep.gameResults[0].optInMatchesNative, false);
  assert.equal(failedStep.gameResults[0].firstDivergentStep.stepIndex, 0);
  assert.deepEqual(failedStep.gameResults[0].failedSteps.optIn, ['s0']);

  // completedArm=false (incomplete arm) is missing, never a pass
  const incomplete = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { optIn: { completedArm: false } }),
    games: ['clash-royale'],
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.gameResults[0].missingReasons.optIn, 'incomplete-arm');

  // install failure: snapshots + events identical but opt-in readback invalid
  const badInstall = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { optIn: { optInReadback: { installed: true, tierCounts: { l1: 1 }, fallbackEventsByReason: {} } } }),
    games: ['clash-royale'],
  });
  assert.equal(badInstall.ok, false);
  const bg = badInstall.gameResults[0];
  assert.equal(bg.optInInstall.installStatus, 'invalid-stats');
  assert.equal(bg.optInMatchesNative, false);
  assert.equal(bg.optInStats, null);
  assert.equal(bg.behaviorPass, false);
});

test('M343 teeth: four arms failing the same step identically still fail closed (P0 never green on shared failure)', () => {
  const failedClick = () => ({
    steps: [{
      index: 1,
      name: 'start-battle',
      action: 'click',
      ok: false,
      error: { message: 'click timeout' },
      snapshot: {
        root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: 'hi' }] },
        screens: {},
        probes: {},
      },
    }],
  });
  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      native: failedClick(),
      nativeAgain: failedClick(),
      optIn: failedClick(),
      optInAgain: failedClick(),
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(report.ok, false, 'identical failure across all four arms must not pass');
  const g = report.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.equal(g.pageErrorsZero, false);
  assert.equal(g.snapshotDeterministic, false);
  assert.equal(g.snapshotMatchesNative, false);
  assert.equal(g.snapshotMatchesNativeAgain, false);
  assert.deepEqual([...g.missingArms].sort(), ['native', 'nativeAgain', 'optIn', 'optInAgain']);
  for (const arm of ['native', 'nativeAgain', 'optIn', 'optInAgain']) {
    assert.equal(g.missingReasons[arm], 'failed-step');
    assert.equal(g.stepFailures[arm].firstReason, 'failed-step');
    assert.deepEqual(g.stepFailures[arm].failedSteps, ['start-battle']);
    assert.equal(g.stepFailures[arm].total, 1);
  }
  assert.equal(report.stats.p0PassedGames, 0);
  assert.equal(report.stats.allP0Passed, false);
  assert.equal(report.stats.stepFailureGames, 1);
  const md = renderOptInMarkdownReport(report);
  assert.match(md, /全部游戏 P0 通过：\*\*否\*\*/);
  assert.match(md, /\| clash-royale \|.*\| 未通过 \|/);
  assert.doesNotMatch(md, /全部游戏 P0 通过：\*\*是\*\*/);
  assert.match(md, /步骤\/快照失败归因/);
  assert.match(md, /ok=false: start-battle/);
});

test('M343 teeth: four arms with the same snapshot.error (or missing snapshot) fail closed', () => {
  const errSteps = () => ({
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { error: 'snapshot function not installed' } }],
  });
  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      native: errSteps(),
      nativeAgain: errSteps(),
      optIn: errSteps(),
      optInAgain: errSteps(),
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(report.ok, false, 'zero valid snapshots must never agree');
  const g = report.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.equal(g.snapshotDeterministic, false);
  assert.equal(g.snapshotMatchesNative, false);
  assert.equal(g.snapshotMatchesNativeAgain, false);
  for (const arm of ['native', 'nativeAgain', 'optIn', 'optInAgain']) {
    assert.equal(g.missingReasons[arm], 'snapshot-error');
    assert.deepEqual(g.stepFailures[arm].snapshotErrorSteps, ['s0']);
  }
  assert.equal(report.stats.p0PassedGames, 0);
  assert.equal(report.p0Projection.snapshot.passed, 0);
  const md = renderOptInMarkdownReport(report);
  assert.match(md, /全部游戏 P0 通过：\*\*否\*\*/);
  assert.match(md, /snapshot\.error: s0/);
  assert.doesNotMatch(md, /全部游戏 P0 通过：\*\*是\*\*/);

  // a missing snapshot on all four arms also fails closed
  const noSnap = () => ({ steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }] });
  const missing = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      native: noSnap(),
      nativeAgain: noSnap(),
      optIn: noSnap(),
      optInAgain: noSnap(),
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.gameResults[0].missingReasons.native, 'snapshot-missing');
  assert.equal(missing.gameResults[0].snapshotMatchesNative, false);
});

test('M343 teeth: settleError / seekError on all four arms identically fail closed; settleTimedOut stays tolerated', () => {
  const withStep = (patch) => ({
    steps: [{
      index: 0,
      name: 's0',
      action: 'waitMs',
      ok: true,
      ...patch,
      snapshot: {
        root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: 'hi' }] },
        screens: {},
        probes: {},
      },
    }],
  });
  for (const [field, reason, listKey] of [['settleError', 'settle-error', 'settleErrorSteps'], ['seekError', 'seek-error', 'seekErrorSteps']]) {
    const same = withStep({ [field]: 'evaluate timed out' });
    const report = buildOptInP0Section({
      rawTraces: fourTraces('clash-royale', { native: same, nativeAgain: same, optIn: same, optInAgain: same }),
      games: ['clash-royale'],
      bundleInjection: INJECTED,
    });
    assert.equal(report.ok, false, `${field} must fail even when identical on all four arms`);
    const g = report.gameResults[0];
    assert.equal(g.p0Pass, false);
    assert.equal(g.behaviorPass, false);
    assert.equal(g.snapshotMatchesNative, false, 'a failed step on either compared arm invalidates snapshot agreement');
    assert.equal(g.snapshotDeterministic, false);
    for (const arm of ['native', 'nativeAgain', 'optIn', 'optInAgain']) {
      assert.equal(g.missingReasons[arm], reason);
      assert.deepEqual(g.stepFailures[arm][listKey], ['s0']);
    }
  }
  const timedOut = withStep({ settleTimedOut: true, settleTimedOutCount: 2 });
  const ok = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { native: timedOut, nativeAgain: timedOut, optIn: timedOut, optInAgain: timedOut }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(ok.ok, true, 'settle deadline fallback is recorded honestly, not treated as a settle error');
});

test('M343 teeth: buildOptInP0Section event mismatches / missing taps fail closed independently of snapshot agreement', () => {
  const changed = defaultTap();
  changed.events[1] = { ...changed.events[1], defaultPrevented: false };
  const ev = buildOptInP0Section({ rawTraces: fourTraces('clash-royale', { optIn: { eventTap: changed } }), games: ['clash-royale'] });
  const g = ev.gameResults[0];
  assert.equal(ev.ok, false);
  assert.equal(g.optInMatchesNative, false, 'identical DOM snapshots cannot mask an event divergence');
  assert.equal(g.eventComparison.pass, false);
  assert.equal(g.eventComparison.reason, 'event-sequence-mismatch');
  assert.equal(g.eventComparison.firstMismatch.index, 1);
  assert.match(g.eventComparison.firstMismatch.reason, /defaultPrevented/);
  assert.equal(g.behaviorPass, false);

  const missingTap = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { optIn: { eventTap: { installed: false, dropped: 0, events: [], error: 'tap not installed' } } }),
    games: ['clash-royale'],
  });
  assert.equal(missingTap.ok, false);
  assert.equal(missingTap.gameResults[0].eventComparison.reason, 'missing-tap');

  const truncated = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { optIn: { eventTap: { ...defaultTap(), dropped: 1 } } }),
    games: ['clash-royale'],
  });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.gameResults[0].eventComparison.reason, 'tap-truncated');
  assert.equal(truncated.p0Projection.events.truncated, 1);
});

test('M343 teeth: installed-but-empty event taps fail closed (no-events, no vacuous green)', () => {
  const emptyTap = { installed: true, version: 'm2-event-tap/1', order: 0, dropped: 0, error: null, events: [] };
  const cmp = compareEventTaps(emptyTap, emptyTap);
  assert.equal(cmp.pass, false);
  assert.equal(cmp.reason, 'no-events');
  assert.equal(cmp.totalReference, 0);
  assert.equal(cmp.totalCandidate, 0);
  assert.match(cmp.mismatches[0].reason, /0 events/);
  const nonEmpty = { installed: true, dropped: 0, events: [rec(1)] };
  assert.equal(compareEventTaps(emptyTap, nonEmpty).pass, false);
  assert.equal(compareEventTaps(emptyTap, nonEmpty).reason, 'no-events');
  assert.equal(compareEventTaps(nonEmpty, emptyTap).reason, 'no-events');

  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      native: { eventTap: emptyTap },
      nativeAgain: { eventTap: emptyTap },
      optIn: { eventTap: emptyTap },
      optInAgain: { eventTap: emptyTap },
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(report.ok, false, 'blank-page empty event logs must never produce a green P0');
  const g = report.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.equal(g.optInMatchesNative, false);
  assert.equal(g.eventComparison.pass, false);
  assert.equal(g.eventComparison.reason, 'no-events');
  assert.equal(g.eventComparisonAgain.reason, 'no-events');
  assert.equal(g.eventDeterminism.pass, false);
  assert.equal(report.stats.allEventsMatched, false);
  assert.equal(report.stats.eventMatchedGames, 0);
  assert.equal(report.p0Projection.events.passed, 0);
  assert.equal(report.p0Projection.events.compared, 1);

  // reviewer repro combined: empty events + same failed step on all arms + blank snapshot
  const failedClick = () => ({
    steps: [{
      index: 0,
      name: 'start-battle',
      action: 'click',
      ok: false,
      error: { message: 'click timeout' },
      snapshot: {
        root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: '' }] },
        screens: {},
        probes: {},
      },
    }],
  });
  const combined = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      native: { eventTap: emptyTap, ...failedClick() },
      nativeAgain: { eventTap: emptyTap, ...failedClick() },
      optIn: { eventTap: emptyTap, ...failedClick() },
      optInAgain: { eventTap: emptyTap, ...failedClick() },
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(combined.ok, false);
  assert.equal(combined.gameResults[0].p0Pass, false);
  assert.equal(combined.stats.p0PassedGames, 0);
  const md = renderOptInMarkdownReport(combined);
  assert.match(md, /全部游戏 P0 通过：\*\*否\*\*/);
  assert.doesNotMatch(md, /全部游戏 P0 通过：\*\*是\*\*/);
});

test('M343 teeth: pageErrors are attributed per arm and break p0Pass even when behavior matches', () => {
  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      nativeAgain: { consoleErrors: [{ message: 'console-warn' }] },
      optIn: { pageErrors: [{ message: 'boom-optin', atStep: 's0' }] },
    }),
    games: ['clash-royale'],
  });
  assert.equal(report.ok, false);
  const g = report.gameResults[0];
  assert.deepEqual(g.pageErrors, { native: 0, nativeAgain: 0, optIn: 1, optInAgain: 0 });
  assert.deepEqual(g.consoleErrors, { native: 0, nativeAgain: 1, optIn: 0, optInAgain: 0 });
  assert.equal(g.behaviorPass, true, 'behavior/events/install still agree');
  assert.equal(g.pageErrorsZero, false);
  assert.equal(g.p0Pass, false, 'pageErrors>0 fails p0Pass');
  assert.equal(report.pageErrorSummary.totalPageErrors, 1);
  assert.deepEqual(report.pageErrorSummary.gamesWithPageErrors, ['clash-royale']);
  assert.equal(report.pageErrorSummary.allZero, false);
  assert.equal(report.stats.allPageErrorsZero, false);
  assert.equal(report.stats.optInPageErrorsTotal, 1);
  assert.equal(report.p0Projection.pageErrors.perGame[0].measured, true);
  assert.equal(report.p0Projection.pageErrors.perGame[0].pageErrors, 1);

  // missing arm => pageErrors unknown, never a measured zero
  const unknown = buildOptInP0Section({ rawTraces: fourTraces().filter((t) => t.arm !== ARM_OPTIN_AGAIN), games: ['clash-royale'] });
  assert.equal(unknown.gameResults[0].pageErrorsZero, false);
  assert.equal(unknown.gameResults[0].missingArms.includes('optInAgain'), true);
  assert.equal(unknown.pageErrorSummary.perGame[0].missing, true);
  assert.equal(unknown.pageErrorSummary.allZero, false);
});

test('M343 teeth: snapshot caliber is strict geometry (zero tolerance) and reuses live-field + ignored-region behavior', () => {
  // geometry-only divergence fails strict, passes only with ignoreRects=true
  const strict = buildOptInP0Section({ rawTraces: fourTraces('clash-royale', { optIn: { rectY: 10.5 } }), games: ['clash-royale'] });
  assert.equal(strict.ok, false);
  assert.equal(strict.gameResults[0].firstDivergentStep.stepIndex, 0);
  const relaxed = buildOptInP0Section({ rawTraces: fourTraces('clash-royale', { optIn: { rectY: 10.5 } }), games: ['clash-royale'], ignoreRects: true, bundleInjection: INJECTED });
  assert.equal(relaxed.ok, true, 'ignoreRects caliber only when explicitly requested');
  assert.equal(relaxed.p0Projection.snapshot.ignoreRects, true);

  // live wall-clock text fields: clash battleState.timerText ignored by default caliber, compared with explicit {}
  const timersDiffer = fourTraces('clash-royale', {
    optIn: { probes: { battleState: { timerText: '2:59', handCards: 4 } } },
    native: { probes: { battleState: { timerText: '3:00', handCards: 4 } } },
    optInAgain: { probes: { battleState: { timerText: '2:58', handCards: 4 } } },
    nativeAgain: { probes: { battleState: { timerText: '3:01', handCards: 4 } } },
  });
  const liveOk = buildOptInP0Section({ rawTraces: timersDiffer, games: ['clash-royale'], bundleInjection: INJECTED });
  assert.equal(liveOk.ok, true, 'declared timerText is live caliber for clash-royale');
  const liveStrict = buildOptInP0Section({ rawTraces: timersDiffer, games: ['clash-royale'], liveProbeFields: {} });
  assert.equal(liveStrict.ok, false, 'explicit empty live map compares timerText and fails');

  // known-random DOM region for random-dice (#floaters child subtree) only when default declared
  const floatersDiff = (text) => ({
    root: {
      node: 'element', tag: 'div', id: 'ui', attrs: {},
      rect: { x: 0, y: 0, width: 10, height: 10 },
      children: [
        { node: 'element', tag: 'div', id: 'floaters', attrs: {}, children: [{ node: 'text', text }] },
        { node: 'text', text: 'stable' },
      ],
    },
    screens: {},
    probes: {},
  });
  const rd = (arm, text) => traceFor('random-dice', arm, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: floatersDiff(text) }] });
  const defaultRegion = buildOptInP0Section({
    rawTraces: [rd(ARM_NATIVE, 'random-A'), rd(ARM_OPTIN, 'random-B'), rd(ARM_OPTIN_AGAIN, 'random-C'), rd(ARM_NATIVE_AGAIN, 'random-D')],
    games: ['random-dice'],
    bundleInjection: INJECTED,
  });
  assert.equal(defaultRegion.ok, true, 'declared #floaters child subtree is ignored by default for random-dice');
  const explicitNone = buildOptInP0Section({
    rawTraces: [rd(ARM_NATIVE, 'random-A'), rd(ARM_OPTIN, 'random-B'), rd(ARM_OPTIN_AGAIN, 'random-C'), rd(ARM_NATIVE_AGAIN, 'random-D')],
    games: ['random-dice'],
    ignoredDomRegions: [],
  });
  assert.equal(explicitNone.ok, false, 'explicit [] regions compares the subtree and fails');
});

test('M343 teeth: buildOptInP0Section rejects unknown games, empty games, and requires explicit bundleInjection status=injected', () => {
  assert.throws(() => buildOptInP0Section({ rawTraces: [], games: [] }), TypeError);
  assert.throws(() => buildOptInP0Section({ rawTraces: [], games: ['not-a-game'] }), /Unsupported M2 game/);
  // omitted bundleInjection is fail-closed (never default-green)
  const omitted = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'] });
  assert.equal(omitted.ok, false, 'omitted bundleInjection must fail closed');
  assert.equal(omitted.bundleInjectionOk, false);
  assert.equal(omitted.stats.p0PassedGames, 0);
  assert.equal(omitted.gameResults[0].p0Pass, false);
  assert.equal(omitted.gameResults[0].bundleInjected, false);
  assert.equal(omitted.p0Projection.evidenceGateOk, false);
  assert.equal(omitted.p0Projection.snapshot.passed, 0, 'projection passed counts are gated when bundle is not injected');
  assert.equal(omitted.p0Projection.events.passed, 0);
  const omittedMd = renderOptInMarkdownReport(omitted);
  assert.match(omittedMd, /bundleInjection 未提供/);
  assert.match(omittedMd, /全部游戏 P0 通过：\*\*否\*\*/);
  assert.match(omittedMd, /\| clash-royale \|.*\| 未通过 \|/);
  assert.doesNotMatch(omittedMd, /全部游戏 P0 通过：\*\*是\*\*/);
  // pending bundle injection can never yield ok / p0Pass true
  const pending = buildOptInP0Section({
    rawTraces: fourTraces(),
    games: ['clash-royale'],
    bundleInjection: { status: 'pending-integration', ok: false },
  });
  assert.equal(pending.ok, false, 'pending bundle injection can never yield ok=true');
  assert.equal(pending.bundleInjectionOk, false);
  assert.equal(pending.stats.p0PassedGames, 0);
  assert.equal(pending.gameResults[0].p0Pass, false, 'per-game p0Pass agrees with the bundle gate');
  const pendingMd = renderOptInMarkdownReport(pending);
  assert.match(pendingMd, /非 injected → fail-closed/);
  // any other status string or non-object bundleInjection is fail-closed too
  const wrongStatus = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: { status: 'built', ok: true } });
  assert.equal(wrongStatus.ok, false);
  assert.equal(wrongStatus.gameResults[0].p0Pass, false);
  const badType = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: 'injected' });
  assert.equal(badType.ok, false);
  assert.equal(badType.gameResults[0].p0Pass, false);
  // explicit status=injected passes the bundle gate
  const injected = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: INJECTED });
  assert.equal(injected.ok, true);
  assert.equal(injected.bundleInjectionOk, true);
  assert.equal(injected.gameResults[0].p0Pass, true);
});

test('M343 teeth: p0Projection measures snapshot truncation from raw traces and marks onlyReference/onlyAdapted unmeasured', () => {
  const kids = Array.from({ length: 24 }, (_, i) => ({ node: 'text', text: `k${i}` }));
  const truncSnap = () => ({
    root: {
      node: 'element', tag: 'div', id: 'app', attrs: {},
      rect: { x: 0, y: 0, width: 10, height: 10 },
      children: kids,
      childCountTruncated: 30,
      childCount: 30,
    },
    screens: {},
    probes: {},
  });
  const withSnap = (snap) => ({ steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: snap }] });
  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      native: withSnap(truncSnap()), nativeAgain: withSnap(truncSnap()),
      optIn: withSnap(truncSnap()), optInAgain: withSnap(truncSnap()),
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(report.ok, true, 'bounded snapshot truncation is disclosed, not a step mismatch');
  const g = report.gameResults[0];
  assert.equal(g.snapshotTruncation.anyTruncated, true);
  assert.equal(g.snapshotTruncation.arms.native.childCountTruncated, 1);
  assert.equal(g.snapshotTruncation.arms.native.maxTruncatedChildren, 30);
  assert.deepEqual(g.snapshotTruncation.arms.native.steps, ['s0']);
  const snapProj = report.p0Projection.snapshot;
  assert.equal(snapProj.truncated, 1);
  assert.deepEqual(snapProj.truncatedGames, ['clash-royale']);
  assert.equal(snapProj.truncationDetail[0].arms.optIn.childCountTruncated, 1);
  assert.equal(snapProj.onlyReference, null);
  assert.equal(snapProj.onlyAdapted, null);
  assert.equal(snapProj.onlyReferenceMeasured, false);
  assert.equal(snapProj.onlyAdaptedMeasured, false);
  assert.equal(report.stats.snapshotTruncatedGames, 1);

  // depth-cut node (element with childCount > 0 and no children) is measured too
  const depthSnap = () => ({ root: { node: 'element', tag: 'div', id: 'app', attrs: {}, children: [{ node: 'element', tag: 'span', attrs: {}, childCount: 3 }] }, screens: {}, probes: {} });
  const depthTrace = (arm) => traceFor('clash-royale', arm, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: depthSnap() }] });
  const depthReport = buildOptInP0Section({
    rawTraces: [depthTrace(ARM_NATIVE), depthTrace(ARM_OPTIN), depthTrace(ARM_OPTIN_AGAIN), depthTrace(ARM_NATIVE_AGAIN)],
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(depthReport.gameResults[0].snapshotTruncation.arms.native.depthCut, 1);
  assert.equal(depthReport.gameResults[0].snapshotTruncation.arms.native.childCountTruncated, 0);
  assert.equal(depthReport.p0Projection.snapshot.truncated, 1);

  // text at the 400-char clip limit is counted as textAtLimit
  const longText = 'x'.repeat(400);
  const textTrace = (arm) => traceFor('clash-royale', arm, { text: longText });
  const textReport = buildOptInP0Section({
    rawTraces: [textTrace(ARM_NATIVE), textTrace(ARM_OPTIN), textTrace(ARM_OPTIN_AGAIN), textTrace(ARM_NATIVE_AGAIN)],
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(textReport.gameResults[0].snapshotTruncation.arms.native.textAtLimit, 1);
  assert.equal(textReport.p0Projection.snapshot.truncated, 1);

  // missing trace => truncation unmeasured, disclosed as such
  const missing = buildOptInP0Section({ rawTraces: fourTraces().filter((t) => t.arm !== ARM_OPTIN), games: ['clash-royale'], bundleInjection: INJECTED });
  assert.deepEqual(missing.p0Projection.snapshot.unmeasuredGames, ['clash-royale']);
  assert.equal(missing.gameResults[0].snapshotTruncation.arms.optIn.measured, false);
});

test('M343 teeth: markdown renderer is honest about missing stats, event mismatches and non-timing scope', () => {
  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      optIn: { optInReadback: { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null } },
    }),
    games: ['clash-royale'],
    generatedAt: '2026-12-26T00:00:00.000Z',
  });
  const md = renderOptInMarkdownReport(report);
  assert.match(md, /opt-in 实验臂双跑 P0 报告/);
  assert.match(md, /非正式计时窗/);
  assert.match(md, /非计时窗/);
  assert.match(md, /fail-closed/);
  assert.match(md, /opt-in 安装状态：status=missing-stats ok=false/);
  assert.match(md, /opt-in tierCounts\/fallbackEventsByReason：无/);
  assert.match(md, /clash-royale/);
  assert.match(md, /opt-in 与 native 一致（两遍）：\*\*否\*\*/);
  const okMd = renderOptInMarkdownReport(buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: INJECTED }));
  assert.match(okMd, /全部游戏 P0 通过：\*\*是\*\*/);
  assert.match(okMd, /opt-in tierCounts：/);
});

test('M343 teeth: compareOptInGame direct call returns missing-trace result and never throws on absent traces', () => {
  const r = compareOptInGame({ gameId: 'clash-royale', native: traceFor('clash-royale', ARM_NATIVE), optIn: null });
  assert.equal(r.p0Pass, false);
  assert.match(r.error, /missing trace/);
  assert.equal(r.optInInstall.installStatus, 'missing-stats');
  assert.deepEqual([...r.missingArms].sort(), ['nativeAgain', 'optIn', 'optInAgain'].sort());
  // missing ignoredDomRegions for an unknown game still throws loudly (fail-closed game whitelist)
  assert.throws(() => compareOptInGame({ gameId: 'unknown-game', native: null, optIn: null }), /Unsupported M2 game/);
});

test('M343 teeth: optin-arm.mjs stays browser-free (no node: imports, no chromium launch)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'optin-arm.mjs'), 'utf8');
  assert.ok(!/from\s+['"]node:/.test(src), 'optin-arm.mjs must not import node: builtins');
  assert.ok(!/chromium\.launch|puppeteer|require\(['"]playwright/.test(src), 'optin-arm.mjs must not launch a browser');
  assert.ok(!/g\.__auditCircuitCoordinator\s*\|\|\s*g\.__auditCircuitCoordinator\b/.test(src), 'no dead self-alias for the coordinator global');
  assert.ok(/typeof coord\.snapshot === 'function'/.test(src), 'coordinator fallback supports UnifiedCircuitCoordinator.snapshot()');
  assert.equal(getGameSteps('clash-royale').length, 14, 'fixture sanity: M310 clash trajectory length');
});

test('M343 teeth: snapshot/flow verdicts are equivalent to compareGameTraces base caliber across normal and edge cases', () => {
  // Map the opt-in arm onto compareGameTraces' bridge-guard slot (with valid
  // bridge stats) and assert the shared snapshot/flow determinism/agreement
  // verdicts are identical. Event comparison is an additive M343 check
  // (default taps are equal here so it does not change the boolean).
  function toBridge(trace) {
    return {
      ...trace,
      arm: 'bridge-guard',
      bridgeStats: { stub: { calls: 1, changed: 1, sameValue: 0 } },
      installStatus: 'installed',
      bridgeArmOk: true,
      installError: null,
    };
  }
  const cases = [
    ['identical', {}],
    ['geometry-0.5px', { optIn: { rectY: 10.5 } }],
    ['flow-error-optin', { optIn: { flowError: 'goto died', steps: [] } }],
    ['failed-step-mismatch', { optIn: { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: false, error: { message: 'x' }, snapshot: { root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: 'hi' }] }, screens: {}, probes: {} } }] } }],
    ['class-diff', { optIn: { cls: 'b' } }],
  ];
  for (const [label, overrides] of cases) {
    for (const ignoreRects of [false, true]) {
      const traces = fourTraces('clash-royale', overrides);
      const native = traces[0];
      const optIn = traces[1];
      const nativeAgain = traces[3];
      const ours = compareOptInGame({ gameId: 'clash-royale', native, nativeAgain, optIn, optInAgain: traces[2], ignoreRects });
      const base = compareGameTraces({ gameId: 'clash-royale', native, nativeAgain, bridge: toBridge(optIn), ignoreRects });
      assert.equal(ours.nativeDeterministic, base.nativeDeterministic, `${label} ignoreRects=${ignoreRects}: nativeDeterministic`);
      assert.equal(ours.optInMatchesNative, base.bridgeMatchesNative, `${label} ignoreRects=${ignoreRects}: agreement`);
      assert.equal(ours.firstDivergentStep?.stepIndex ?? null, base.firstDivergentStep?.stepIndex ?? null, `${label} ignoreRects=${ignoreRects}: first divergent step index`);
      assert.equal(ours.snapshotMatchesNative, base.agreementDiffs.length === 0, `${label}: snapshot agreement`);
    }
  }
  // ignored-region caliber equivalence (random-dice default #floaters child subtree)
  const rdNative = traceFor('random-dice', ARM_NATIVE, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: 'ui', attrs: {}, children: [{ node: 'element', tag: 'div', id: 'floaters', attrs: {}, children: [{ node: 'text', text: 'A' }] }] }, screens: {}, probes: {} } }] });
  const rdNativeAgain = traceFor('random-dice', ARM_NATIVE_AGAIN, { steps: rdNative.steps });
  const rdOptIn = traceFor('random-dice', ARM_OPTIN, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: 'ui', attrs: {}, children: [{ node: 'element', tag: 'div', id: 'floaters', attrs: {}, children: [{ node: 'text', text: 'B' }] }] }, screens: {}, probes: {} } }] });
  const rdOptInAgain = traceFor('random-dice', ARM_OPTIN_AGAIN, { steps: rdOptIn.steps });
  const oursRd = compareOptInGame({ gameId: 'random-dice', native: rdNative, nativeAgain: rdNativeAgain, optIn: rdOptIn, optInAgain: rdOptInAgain });
  const baseRd = compareGameTraces({ gameId: 'random-dice', native: rdNative, nativeAgain: rdNativeAgain, bridge: toBridge(rdOptIn) });
  assert.equal(oursRd.optInMatchesNative, true);
  assert.equal(oursRd.snapshotMatchesNative, true);
  assert.equal(baseRd.bridgeMatchesNative, true);
  const strictRd = compareOptInGame({ gameId: 'random-dice', native: rdNative, nativeAgain: rdNativeAgain, optIn: rdOptIn, optInAgain: rdOptInAgain, ignoredDomRegions: [] });
  const strictBase = compareGameTraces({ gameId: 'random-dice', native: rdNative, nativeAgain: rdNativeAgain, bridge: toBridge(rdOptIn), ignoredDomRegions: [] });
  assert.equal(strictRd.optInMatchesNative, false);
  assert.equal(strictBase.bridgeMatchesNative, false);
  // live-field caliber equivalence (clash battleState.timerText)
  const liveOpts = {
    native: { probes: { battleState: { timerText: '3:00' } } },
    nativeAgain: { probes: { battleState: { timerText: '3:01' } } },
    optIn: { probes: { battleState: { timerText: '2:59' } } },
    optInAgain: { probes: { battleState: { timerText: '2:58' } } },
  };
  const liveTraces = fourTraces('clash-royale', liveOpts);
  const oursLive = compareOptInGame({ gameId: 'clash-royale', native: liveTraces[0], nativeAgain: liveTraces[3], optIn: liveTraces[1], optInAgain: liveTraces[2] });
  const baseLive = compareGameTraces({ gameId: 'clash-royale', native: liveTraces[0], nativeAgain: liveTraces[3], bridge: toBridge(liveTraces[1]) });
  assert.equal(oursLive.nativeDeterministic, true);
  assert.equal(baseLive.nativeDeterministic, true);
  assert.equal(oursLive.optInMatchesNative, baseLive.bridgeMatchesNative);
  // M343 is intentionally stricter than base on a flowError'd native arm:
  // an incomplete arm is never "deterministic" even if both passes failed alike.
  const nfTraces = fourTraces('clash-royale', { native: { flowError: 'native died', steps: [] }, nativeAgain: { flowError: 'native died', steps: [] } });
  const oursNf = compareOptInGame({ gameId: 'clash-royale', native: nfTraces[0], nativeAgain: nfTraces[3], optIn: nfTraces[1], optInAgain: nfTraces[2] });
  assert.equal(oursNf.nativeDeterministic, false);
  assert.equal(oursNf.p0Pass, false);
  assert.deepEqual([...oursNf.missingArms].sort(), ['native', 'nativeAgain']);
});

test('M343 teeth: trace map keys preserve game::arm pairing and canonicalize arm aliases (optin/native_again)', () => {
  const traces = fourTraces('clash-royale');
  const aliased = traces.map((tr) => {
    if (tr.arm === ARM_OPTIN) return { ...tr, arm: 'optin' };
    if (tr.arm === ARM_NATIVE_AGAIN) return { ...tr, arm: 'native_again' };
    return tr;
  });
  const report = buildOptInP0Section({ rawTraces: aliased, games: ['clash-royale'], bundleInjection: INJECTED });
  assert.equal(report.ok, true, 'alias arm names are canonicalized into the same game::arm key');
  assert.equal(report.stats.p0PassedGames, 1);
  // the same arm label from a DIFFERENT game must not satisfy this game's pairing
  const crossGame = [traceFor('boxhead', ARM_NATIVE), traceFor('boxhead', ARM_OPTIN), traceFor('boxhead', ARM_OPTIN_AGAIN), traceFor('boxhead', ARM_NATIVE_AGAIN)];
  const cross = buildOptInP0Section({ rawTraces: crossGame, games: ['clash-royale'] });
  assert.equal(cross.ok, false);
  assert.match(cross.gameResults[0].error, /missing trace/);
});
