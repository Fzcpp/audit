// M155 (ex-M343): pure-Node toothy tests for tools/m2/optin-arm.mjs. The
// audit opt-in arms are retired: only native/native-again determinism
// remains, and stale opt-in traces/arms fail closed.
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
  optinP0FormalSchemaGaps,
  renderOptInMarkdownReport,
} from '../../tools/m2/optin-arm.mjs';
import { getGameSteps, M2_GAMES } from '../../tools/m2/trajectories.mjs';
import { compareTraces } from '../../tools/m2/trace-normalize.mjs';
import { firstStepDiff } from '../../tools/m2/compare.mjs';
import { M2_FORMAL_GAMES, M2_FORMAL_PREFERRED_GAMES } from '../../tools/m2/formal-gate-schema.mjs';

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

test('M155: readOptinReadbackInPage is a stale-bundle detector (absent vs present, never throws)', () => {
  const runIn = (setup) => {
    const ctx = vm.createContext({});
    if (setup) vm.runInContext(setup, ctx);
    return JSON.parse(JSON.stringify(vm.runInContext(`(${String(readOptinReadbackInPage)})()`, ctx)));
  };
  const empty = runIn('');
  assert.equal(empty.installed, false);
  assert.equal(empty.present, false);
  assert.equal(empty.tierCounts, null);

  const hooked = runIn(`globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 2 }, fallbackEventsByReason: { BRIDGE_REJECT: 1 }, stats: { l1Writes: 2 } });`);
  assert.equal(hooked.present, true, 'stale readback hook must be detected');
  assert.equal(hooked.installed, true);
  assert.deepEqual(hooked.tierCounts, { l1: 2 });
  assert.deepEqual(hooked.fallbackEventsByReason, { BRIDGE_REJECT: 1 });
  assert.equal(optinArmVerdict('native', hooked).ok, false, 'stale bundle present fails the native verdict closed');

  const managerOnly = runIn(`globalThis.__auditOptInManager = { getStats: () => ({ tierCounts: { l1: 5 } }) };`);
  assert.equal(managerOnly.present, true);
  assert.equal(managerOnly.tierCounts, null, 'detector does not compose stats; presence alone fails closed');

  const coordOnly = runIn(`globalThis.__auditCircuitCoordinator = {};`);
  assert.equal(coordOnly.present, true);

  const throwing = runIn(`globalThis.__auditOptinReadback = () => { throw new Error('readback boom'); };`);
  assert.equal(throwing.present, true, 'a throwing stale hook is still detected as present');
  assert.equal(throwing.tierCounts, null);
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

test('M155: optinArmVerdict — native absent ok, stale bundle fails closed, retired arms unknown', () => {
  assert.equal(optinArmVerdict('native', null).installStatus, 'absent');
  assert.equal(optinArmVerdict('native', null).ok, true);
  assert.equal(optinArmVerdict('native-again', null).ok, true);
  assert.equal(optinArmVerdict('native', { installed: false, present: false }).ok, true);
  assert.equal(optinArmVerdict('wat', null).ok, false);
  assert.equal(optinArmVerdict('wat', null).installStatus, 'unknown-arm');
  // retired opt-in arms are unknown arms now (never a silent native pass)
  for (const arm of ['opt-in', 'opt-in-again', 'audit', 'optin']) {
    const v = optinArmVerdict(arm, null);
    assert.equal(v.ok, false, `${arm} must fail closed`);
    assert.equal(v.installStatus, 'unknown-arm');
  }
  // stale bundle present on a native arm fails closed, with disclosure copies
  const stale = optinArmVerdict('native', { installed: true, present: true, tierCounts: { l1: 2 }, fallbackEventsByReason: { CIRCUIT_OPEN: 1 }, stats: { l1Writes: 2 } });
  assert.equal(stale.ok, false);
  assert.equal(stale.installStatus, 'stale-bundle-present');
  assert.equal(stale.present, true);
  assert.deepEqual(stale.tierCounts, { l1: 2 });
  assert.equal(Object.isFrozen(stale), true);
  // garbled stale stats stay fail-closed (null maps), presence still reported
  const garbled = optinArmVerdict('native', { installed: true, present: true, tierCounts: { l1: -1 }, fallbackEventsByReason: null });
  assert.equal(garbled.ok, false);
  assert.equal(garbled.tierCounts, null);
});

test('M155: optinArmVerdict returns a fresh frozen stats copy and never freezes caller input', () => {
  const input = {
    installed: true,
    present: true,
    tierCounts: { l1: 2 },
    fallbackEventsByReason: { CIRCUIT_OPEN: 1 },
    stats: { l1Writes: 2, nested: { a: 1 } },
  };
  const before = JSON.stringify(input);
  const v = optinArmVerdict('native', input);
  assert.equal(JSON.stringify(input), before, 'input must not be mutated');
  assert.equal(Object.isFrozen(input), false, 'input must not be frozen');
  assert.equal(Object.isFrozen(input.stats), false, 'input.stats must not be frozen');
  assert.equal(Object.isFrozen(input.stats.nested), false, 'nested input stats must not be frozen');
  assert.notEqual(v.stats, input.stats, 'stats must be a fresh copy');
  assert.deepEqual(v.stats, { l1Writes: 2, nested: { a: 1 } });
  assert.equal(Object.isFrozen(v.stats), true);
  input.stats.nested.a = 99;
  input.stats.extra = true;
  assert.equal(v.stats.nested.a, 1, 'mutating input afterwards must not affect the verdict');
  assert.equal('extra' in v.stats, false);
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
          if (name === 'readOptinReadbackInPage') return { installed: false, present: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null };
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

test('M155: armProfile — only native/native-again remain; opt-in/audit aliases fail closed', () => {
  assert.deepEqual([...OPTIN_DUAL_ARMS], ['native', 'native-again']);
  assert.equal(canonicalArmName('native_again'), 'native-again');
  assert.equal(canonicalArmName('nativeagain'), 'native-again');
  assert.equal(canonicalArmName('optin'), null);
  assert.equal(canonicalArmName('opt_in'), null);
  assert.equal(canonicalArmName('opt-in'), null);
  assert.equal(canonicalArmName('opt-in-again'), null);
  assert.equal(canonicalArmName('audit'), null);
  assert.equal(canonicalArmName('wat'), null);
  assert.equal(armProfile('native').injectOptInBundle, false);
  assert.equal(armProfile('native-again').injectOptInBundle, false);
  assert.equal(armProfile('native').role, 'native');
  assert.throws(() => armProfile('opt-in'), RangeError);
  assert.throws(() => armProfile('audit'), RangeError);
  assert.throws(() => armProfile('nope'), RangeError);
});

test('M155: runTrajectoryArm rejects missing inputs and retired arms; bundleScript option is ignored', async () => {
  const { browser } = fakeBrowserFor();
  await assert.rejects(() => runTrajectoryArm({}), RangeError);
  await assert.rejects(() => runTrajectoryArm({ arm: 'native', game: tinyGame(), browser: {}, payload: {} }), TypeError);
  await assert.rejects(() => runTrajectoryArm({ arm: 'wat', game: tinyGame(), browser, payload: {} }), RangeError);
  await assert.rejects(() => runTrajectoryArm({ arm: 'opt-in', game: tinyGame(), browser, payload: {} }), RangeError);
  await assert.rejects(() => runTrajectoryArm({ arm: 'audit', game: tinyGame(), browser, payload: {} }), RangeError);

  const payload = {
    snapshotScript: 'function snapshotInPage(){return {};}',
    serverUrl: 'http://127.0.0.1:1',
    bundleScript: 'globalThis.__stale = 1;',
  };
  const trace = await runTrajectoryArm({ arm: 'native', game: tinyGame(), browser, payload });
  assert.equal(trace.flowError, null, 'a stale bundleScript option must not block or alter the native pass');
  assert.equal(trace.steps.length, 5);
  assert.equal(trace.completedArm, true);
  assert.equal(trace.installStatus, 'absent');
  assert.equal(trace.optInArmOk, true);
  assert.equal(trace.optInStats, null);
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
  const trace = await runTrajectoryArm({ arm: 'native', game: tinyGame(), browser, payload });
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
      : { installed: false, present: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null },
  };
}

const OPTIN = ARM_OPTIN;
const ABSENT = Object.freeze({ status: 'absent', ok: true });
const INJECTED = ABSENT;

function fourTraces(gameId = 'clash-royale', overrides = {}) {
  // M155: only the two native passes remain. overrides.optIn/optInAgain are
  // folded onto native/nativeAgain respectively so legacy divergent-arm
  // fixtures now diverge the determinism counterpart instead.
  const merged = (a, b) => ({ ...(a || {}), ...(b || {}) });
  return [
    traceFor(gameId, ARM_NATIVE, merged(overrides.native, overrides.optIn)),
    traceFor(gameId, ARM_NATIVE_AGAIN, merged(overrides.nativeAgain, overrides.optInAgain)),
  ];
}

test('M343 teeth: buildOptInP0Section passes only when both native passes agree on snapshots, events and pageErrors', () => {
  const input = { rawTraces: fourTraces(), games: ['clash-royale'], environment: { fake: true }, generatedAt: '2026-12-26T00:00:00.000Z', bundleInjection: { status: 'absent', ok: true } };
  const before = JSON.stringify(input);
  const report = buildOptInP0Section(input);
  assert.equal(JSON.stringify(input), before, 'input traces must not be mutated');
  assert.equal(report.schemaVersion, OPTIN_P0_SCHEMA_VERSION);
  assert.equal(report.ok, true);
  assert.equal(report.stats.games, 1);
  assert.equal(report.stats.p0PassedGames, 1);
  assert.equal(report.stats.allP0Passed, true);
  assert.equal(report.stats.allEventsMatched, true);
  assert.equal(report.stats.allPageErrorsZero, true);
  assert.equal(report.bundleInjectionOk, true);
  assert.equal(report.bundleInjectionGate, null);
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  assert.equal(report.p0Projection.partialProjection, true);
  assert.equal(report.p0Projection.evidenceGateOk, true);
  assert.ok(Array.isArray(report.p0Projection.formalSchemaGaps) && report.p0Projection.formalSchemaGaps.length > 0);
  assert.equal(Object.isFrozen(report.p0Projection.formalSchemaGaps), true);
  assert.ok(report.p0Projection.formalSchemaGaps.some((g) => g.includes('pageErrors.perGame.clash-royale.nonFavicon404')), 'pageErrors 非 pageerror 通道缺项逐项列出');
  assert.ok(report.p0Projection.formalSchemaGaps.some((g) => g === 'p0.games: missing M2 preferred game "boxhead"'));
  assert.ok(!report.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.onlyReference') || g.startsWith('p0.snapshot.onlyAdapted')), 'measured onlyReference/onlyAdapted are not a gap');
  assert.match(report.p0Projection.note, /formalSchemaCompliant=false/);
  assert.match(report.p0Projection.note, /formalSchemaGaps/);
  const projSnap = report.p0Projection.snapshot;
  assert.equal(projSnap.compared, 1);
  assert.equal(projSnap.passed, 1);
  assert.equal(projSnap.onlyReference, 0, 'identical native passes measure an exact 0');
  assert.equal(projSnap.onlyAdapted, 0, 'identical native passes measure an exact 0');
  assert.equal(projSnap.onlyReferenceMeasured, true);
  assert.equal(projSnap.onlyAdaptedMeasured, true);
  assert.equal(projSnap.nodeDiffMeasured, true);
  assert.deepEqual(projSnap.nodeDiffDetail, [{ gameId: 'clash-royale', measured: true, onlyReference: 0, onlyAdapted: 0, reason: null, divergedSteps: [] }]);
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
  assert.equal(g.nativeDeterministic, true);
  assert.equal(g.optInInstall.installStatus, 'absent');
  assert.equal(g.optInInstallAgain.installStatus, 'absent');
  assert.equal(g.optInStats, null);
  assert.equal(g.optInStatsAgain, null);
  assert.equal(g.eventComparison.pass, true);
  assert.equal(g.eventComparison.totalReference, 2);
  assert.equal(g.firstDivergentStep, null);
  // returned report is frozen and it is a copy (mutating it throws / does not touch inputs)
  assert.equal(Object.isFrozen(report), true);
});

test('M343 teeth: buildOptInP0Section fails closed on missing traces, duplicate keys, flowError, failed steps and install failures', () => {
  // missing opt-in trace
  const missing = buildOptInP0Section({ rawTraces: fourTraces().filter((t) => t.arm !== ARM_NATIVE_AGAIN), games: ['clash-royale'] });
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
    rawTraces: fourTraces('clash-royale', { nativeAgain: { flowError: 'goto died', steps: [] } }),
    games: ['clash-royale'],
  });
  assert.equal(flow.ok, false);
  const fg = flow.gameResults[0];
  assert.equal(fg.nativeDeterministic, false);
  assert.equal(fg.p0Pass, false);
  assert.ok(fg.missingArms.includes('nativeAgain'));
  assert.equal(fg.missingReasons.nativeAgain, 'flow-error');

  // step ok=false mismatch breaks agreement
  const failedStep = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      nativeAgain: { steps: [{ index: 0, name: 's0', action: 'click', ok: false, error: { message: 'click timeout' }, snapshot: { root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: 'hi' }] }, screens: {}, probes: {} } }] },
    }),
    games: ['clash-royale'],
  });
  assert.equal(failedStep.ok, false);
  assert.equal(failedStep.gameResults[0].nativeDeterministic, false);
  assert.equal(failedStep.gameResults[0].firstDivergentStep.stepIndex, 0);
  assert.deepEqual(failedStep.gameResults[0].failedSteps.nativeAgain, ['s0']);

  // completedArm=false (incomplete arm) is missing, never a pass
  const incomplete = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { nativeAgain: { completedArm: false } }),
    games: ['clash-royale'],
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.gameResults[0].missingReasons.nativeAgain, 'incomplete-arm');

  // stale-bundle failure: snapshots + events identical but a retired
  // opt-in bundle is detected in one native pass
  const badInstall = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { nativeAgain: { optInReadback: { installed: true, present: true, tierCounts: { l1: 1 }, fallbackEventsByReason: {} } } }),
    games: ['clash-royale'],
  });
  assert.equal(badInstall.ok, false);
  const bg = badInstall.gameResults[0];
  assert.equal(bg.optInInstallAgain.installStatus, 'stale-bundle-present');
  assert.equal(bg.nativeDeterministic, true, 'snapshots/events still deterministically agree');
  assert.notEqual(bg.optInStatsAgain, null, 'stale stats are disclosed for the report');
  assert.equal(bg.optInStatsAgain.tierCounts.l1, 1);
  assert.equal(bg.behaviorPass, false);
});

test('M343 teeth: both native passes failing the same step identically still fail closed (P0 never green on shared failure)', () => {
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
  assert.equal(report.ok, false, 'identical failure across both native passes must not pass');
  const g = report.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.equal(g.pageErrorsZero, false);
  assert.equal(g.snapshotDeterministic, false);
  assert.deepEqual([...g.missingArms].sort(), ['native', 'nativeAgain']);
  for (const arm of ['native', 'nativeAgain']) {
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

test('M343 teeth: both native passes with the same snapshot.error (or missing snapshot) fail closed', () => {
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
  for (const arm of ['native', 'nativeAgain']) {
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
  assert.equal(missing.gameResults[0].snapshotDeterministic, false);
});

test('M343 teeth: settleError / seekError on both native passes identically fail closed; settleTimedOut stays tolerated', () => {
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
    assert.equal(report.ok, false, `${field} must fail even when identical on both native passes`);
    const g = report.gameResults[0];
    assert.equal(g.p0Pass, false);
    assert.equal(g.behaviorPass, false);
    assert.equal(g.snapshotDeterministic, false);
    for (const arm of ['native', 'nativeAgain']) {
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
  const ev = buildOptInP0Section({ rawTraces: fourTraces('clash-royale', { native: { eventTap: changed } }), games: ['clash-royale'] });
  const g = ev.gameResults[0];
  assert.equal(ev.ok, false);
  assert.equal(g.nativeDeterministic, false, 'identical DOM snapshots cannot mask an event divergence');
  assert.equal(g.eventComparison.pass, false);
  assert.equal(g.eventComparison.reason, 'event-sequence-mismatch');
  assert.equal(g.eventComparison.firstMismatch.index, 1);
  assert.match(g.eventComparison.firstMismatch.reason, /defaultPrevented/);
  assert.equal(g.behaviorPass, false);

  const missingTap = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { native: { eventTap: { installed: false, dropped: 0, events: [], error: 'tap not installed' } } }),
    games: ['clash-royale'],
  });
  assert.equal(missingTap.ok, false);
  assert.equal(missingTap.gameResults[0].eventComparison.reason, 'missing-tap');

  const truncated = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', { native: { eventTap: { ...defaultTap(), dropped: 1 } } }),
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
    }),
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(report.ok, false, 'blank-page empty event logs must never produce a green P0');
  const g = report.gameResults[0];
  assert.equal(g.p0Pass, false);
  assert.equal(g.behaviorPass, false);
  assert.equal(g.nativeDeterministic, false);
  assert.equal(g.eventComparison.pass, false);
  assert.equal(g.eventComparison.reason, 'no-events');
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
  assert.deepEqual(g.pageErrors, { native: 1, nativeAgain: 0 });
  assert.deepEqual(g.consoleErrors, { native: 0, nativeAgain: 1 });
  assert.equal(g.behaviorPass, true, 'behavior/events/install still agree');
  assert.equal(g.pageErrorsZero, false);
  assert.equal(g.p0Pass, false, 'pageErrors>0 fails p0Pass');
  assert.equal(report.pageErrorSummary.totalPageErrors, 1);
  assert.deepEqual(report.pageErrorSummary.gamesWithPageErrors, ['clash-royale']);
  assert.equal(report.pageErrorSummary.allZero, false);
  assert.equal(report.stats.allPageErrorsZero, false);
  assert.equal(report.p0Projection.pageErrors.perGame[0].measured, true);
  assert.equal(report.p0Projection.pageErrors.perGame[0].pageErrors, 1);

  // missing arm => pageErrors unknown, never a measured zero
  const unknown = buildOptInP0Section({ rawTraces: fourTraces().filter((t) => t.arm !== ARM_NATIVE_AGAIN), games: ['clash-royale'] });
  assert.equal(unknown.gameResults[0].pageErrorsZero, false);
  assert.equal(unknown.gameResults[0].missingArms.includes('nativeAgain'), true);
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

test('M155: buildOptInP0Section rejects unknown/empty games; bundle gate now requires status=absent', () => {
  assert.throws(() => buildOptInP0Section({ rawTraces: [], games: [] }), TypeError);
  assert.throws(() => buildOptInP0Section({ rawTraces: [], games: ['not-a-game'] }), /Unsupported M2 game/);
  // omitted bundleInjection is treated as absent (no bundle exists any more)
  const omitted = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'] });
  assert.equal(omitted.ok, true, 'omitted bundleInjection means absent in M155');
  assert.equal(omitted.bundleInjectionOk, true);
  assert.equal(omitted.stats.p0PassedGames, 1);
  assert.equal(omitted.gameResults[0].p0Pass, true);
  assert.equal(omitted.p0Projection.evidenceGateOk, true);
  assert.equal(omitted.p0Projection.snapshot.passed, 1);
  assert.equal(omitted.p0Projection.events.passed, 1);
  const omittedMd = renderOptInMarkdownReport(omitted);
  assert.match(omittedMd, /全部游戏 P0 通过：\*\*是\*\*/);
  assert.doesNotMatch(omittedMd, /status=injected/);
  // explicit absent passes the gate
  const absent = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: { status: 'absent', ok: true } });
  assert.equal(absent.ok, true);
  assert.equal(absent.bundleInjectionOk, true);
  // the retired injected status (and every other status) fails closed
  for (const status of ['injected', 'pending-integration', 'built']) {
    const bad = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: { status, ok: true } });
    assert.equal(bad.ok, false, `status=${status} must fail closed`);
    assert.equal(bad.bundleInjectionOk, false);
    assert.equal(bad.stats.p0PassedGames, 0);
    assert.equal(bad.gameResults[0].p0Pass, false);
    assert.equal(bad.gameResults[0].bundleInjected, false);
  }
  // present-but-malformed bundleInjection must fail closed (only omitted or
  // {status:'absent'} is accepted)
  for (const malformed of ['injected', null, 42, [], { ok: true }]) {
    const badType = buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: malformed });
    assert.equal(badType.ok, false, `malformed bundleInjection ${JSON.stringify(malformed)} must fail closed`);
    assert.equal(badType.bundleInjectionOk, false);
    assert.equal(badType.stats.p0PassedGames, 0);
    assert.equal(badType.gameResults[0].p0Pass, false);
    assert.match(badType.bundleInjectionGate, /bundleInjection/);
  }
  const malformedMd = renderOptInMarkdownReport(buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: 'injected' }));
  assert.match(malformedMd, /bundleInjection 畸形/);
});

test('M343 teeth: p0Projection measures snapshot truncation and node-set onlyReference/onlyAdapted from raw traces', () => {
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
  assert.equal(snapProj.truncationDetail[0].arms.nativeAgain.childCountTruncated, 1);
  assert.equal(snapProj.onlyReference, 0);
  assert.equal(snapProj.onlyAdapted, 0);
  assert.equal(snapProj.onlyReferenceMeasured, true);
  assert.equal(snapProj.onlyAdaptedMeasured, true);
  assert.equal(report.stats.snapshotTruncatedGames, 1);

  // depth-cut node (element with childCount > 0 and no children) is measured too
  const depthSnap = () => ({ root: { node: 'element', tag: 'div', id: 'app', attrs: {}, children: [{ node: 'element', tag: 'span', attrs: {}, childCount: 3 }] }, screens: {}, probes: {} });
  const depthTrace = (arm) => traceFor('clash-royale', arm, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: depthSnap() }] });
  const depthReport = buildOptInP0Section({
    rawTraces: [depthTrace(ARM_NATIVE), depthTrace(ARM_NATIVE_AGAIN)],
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
    rawTraces: [textTrace(ARM_NATIVE), textTrace(ARM_NATIVE_AGAIN)],
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  assert.equal(textReport.gameResults[0].snapshotTruncation.arms.native.textAtLimit, 1);
  assert.equal(textReport.p0Projection.snapshot.truncated, 1);

  // missing trace => truncation unmeasured, disclosed as such
  const missing = buildOptInP0Section({ rawTraces: fourTraces().filter((t) => t.arm !== ARM_NATIVE_AGAIN), games: ['clash-royale'], bundleInjection: INJECTED });
  assert.deepEqual(missing.p0Projection.snapshot.unmeasuredGames, ['clash-royale']);
  assert.equal(missing.gameResults[0].snapshotTruncation.arms.nativeAgain.measured, false);
  assert.equal(missing.p0Projection.snapshot.onlyReference, null, 'missing determinism pass fails closed to unmeasured, never 0');
  assert.equal(missing.p0Projection.snapshot.onlyAdapted, null);
  assert.equal(missing.p0Projection.snapshot.onlyReferenceMeasured, false);
  assert.equal(missing.p0Projection.snapshot.onlyAdaptedMeasured, false);
  assert.equal(missing.p0Projection.snapshot.nodeDiffDetail[0].measured, false);
  assert.equal(missing.p0Projection.snapshot.nodeDiffDetail[0].reason, 'nativeAgain:missing-trace');
  assert.ok(missing.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.onlyReference: unmeasured')));
  assert.ok(missing.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.onlyAdapted: unmeasured')));
});

test('M155: markdown renderer is honest about stale-bundle detection, determinism and non-timing scope', () => {
  const report = buildOptInP0Section({
    rawTraces: fourTraces('clash-royale', {
      nativeAgain: { optInReadback: { installed: true, present: true, tierCounts: { l1: 1 }, fallbackEventsByReason: {} } },
    }),
    games: ['clash-royale'],
    generatedAt: '2026-12-26T00:00:00.000Z',
  });
  const md = renderOptInMarkdownReport(report);
  assert.match(md, /原生确定性双跑 P0 报告/);
  assert.match(md, /非正式计时窗|非计时窗/);
  assert.match(md, /fail-closed/);
  assert.match(md, /残留 bundle 检出：native\[present=false status=absent\] native-again\[present=true status=stale-bundle-present\]/);
  assert.match(md, /残留 bundle tierCounts（仅披露，native-again）/);
  assert.match(md, /clash-royale/);
  assert.match(md, /检出残留 bundle/);
  const okMd = renderOptInMarkdownReport(buildOptInP0Section({ rawTraces: fourTraces(), games: ['clash-royale'], bundleInjection: INJECTED }));
  assert.match(okMd, /全部游戏 P0 通过：\*\*是\*\*/);
  assert.doesNotMatch(okMd, /残留 bundle tierCounts/);
});

test('M155: compareOptInGame direct call returns missing-trace result and never throws on absent traces', () => {
  const r = compareOptInGame({ gameId: 'clash-royale', native: traceFor('clash-royale', ARM_NATIVE) });
  assert.equal(r.p0Pass, false);
  assert.match(r.error, /missing trace/);
  assert.equal(r.optInInstall.installStatus, 'absent');
  assert.deepEqual([...r.missingArms].sort(), ['nativeAgain']);
  // a stale opt-in arm passed positionally is ignored (retired), never compared
  const r2 = compareOptInGame({ gameId: 'clash-royale', native: traceFor('clash-royale', ARM_NATIVE), nativeAgain: traceFor('clash-royale', ARM_NATIVE_AGAIN), optIn: traceFor('clash-royale', ARM_OPTIN) });
  assert.equal(r2.p0Pass, true, 'retired optIn field is ignored; the two native passes agree');
  // missing ignoredDomRegions for an unknown game still throws loudly (fail-closed game whitelist)
  assert.throws(() => compareOptInGame({ gameId: 'unknown-game' }), /Unsupported M2 game/);
});

test('M343 teeth: optin-arm.mjs stays browser-free (no node: imports, no chromium launch)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'optin-arm.mjs'), 'utf8');
  assert.ok(!/from\s+['"]node:/.test(src), 'optin-arm.mjs must not import node: builtins');
  assert.ok(!/chromium\.launch|puppeteer|require\(['"]playwright/.test(src), 'optin-arm.mjs must not launch a browser');
  assert.ok(!/g\.__auditCircuitCoordinator\s*\|\|\s*g\.__auditCircuitCoordinator\b/.test(src), 'no dead self-alias for the coordinator global');
  assert.ok(!/payload\.bundleScript[\s\S]{0,120}addInitScript\(bundleScript\)/.test(src), 'no bundle injection path remains (M155)');
  assert.ok(src.includes('stale-bundle-present'), 'stale opt-in bundle detector remains fail-closed');
  assert.equal(getGameSteps('clash-royale').length, 14, 'fixture sanity: M310 clash trajectory length');
});

test('M155: snapshot/flow verdicts match the shared base caliber (native determinism)', () => {
  const cases = [
    ['identical', {}],
    ['geometry-0.5px', { nativeAgain: { rectY: 10.5 } }],
    ['flow-error-nativeagain', { nativeAgain: { flowError: 'goto died', steps: [] } }],
    ['failed-step-mismatch', { nativeAgain: { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: false, error: { message: 'x' }, snapshot: { root: { node: 'element', tag: 'div', id: 'app', attrs: { class: 'a' }, rect: { x: 0, y: 10, width: 100, height: 50 }, children: [{ node: 'text', text: 'hi' }] }, screens: {}, probes: {} } }] } }],
    ['class-diff', { nativeAgain: { cls: 'b' } }],
  ];
  for (const [label, overrides] of cases) {
    for (const ignoreRects of [false, true]) {
      const traces = fourTraces('clash-royale', overrides);
      const native = traces[0];
      const nativeAgain = traces[1];
      const ours = compareOptInGame({ gameId: 'clash-royale', native, nativeAgain, ignoreRects });
      const meta = { caseId: 'clash-royale', ignoreRects };
      const baseDet = compareTraces(native, nativeAgain, meta);
      assert.equal(ours.nativeDeterministic, baseDet.matched && (native.flowError || null) === (nativeAgain.flowError || null) && ours.missingArms.length === 0, `${label} ignoreRects=${ignoreRects}: nativeDeterministic`);
      assert.equal(ours.snapshotDeterministic, baseDet.matched && ours.missingArms.length === 0, `${label}: snapshot determinism`);
      const baseFirst = firstStepDiff(native, nativeAgain, { ignoreRects });
      assert.equal(ours.firstDivergentStep?.stepIndex ?? null, (oursNativeDeterministic(ours) ? null : baseFirst?.stepIndex) ?? null, `${label} ignoreRects=${ignoreRects}: first divergent step index`);
    }
  }
  function oursNativeDeterministic(o) { return o.nativeDeterministic === true; }
  // ignored-region caliber (random-dice default #floaters child subtree)
  const rdNative = traceFor('random-dice', ARM_NATIVE, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: 'ui', attrs: {}, children: [{ node: 'element', tag: 'div', id: 'floaters', attrs: {}, children: [{ node: 'text', text: 'A' }] }] }, screens: {}, probes: {} } }] });
  const rdNativeAgain = traceFor('random-dice', ARM_NATIVE_AGAIN, { steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: 'ui', attrs: {}, children: [{ node: 'element', tag: 'div', id: 'floaters', attrs: {}, children: [{ node: 'text', text: 'B' }] }] }, screens: {}, probes: {} } }] });
  const oursRd = compareOptInGame({ gameId: 'random-dice', native: rdNative, nativeAgain: rdNativeAgain });
  assert.equal(oursRd.nativeDeterministic, true);
  assert.equal(oursRd.snapshotDeterministic, true);
  const strictRd = compareOptInGame({ gameId: 'random-dice', native: rdNative, nativeAgain: rdNativeAgain, ignoredDomRegions: [] });
  assert.equal(strictRd.nativeDeterministic, false);
  // live-field caliber (clash battleState.timerText)
  const liveTraces = fourTraces('clash-royale', {
    native: { probes: { battleState: { timerText: '3:00' } } },
    nativeAgain: { probes: { battleState: { timerText: '3:01' } } },
  });
  const oursLive = compareOptInGame({ gameId: 'clash-royale', native: liveTraces[0], nativeAgain: liveTraces[1] });
  assert.equal(oursLive.nativeDeterministic, true);
  // M155 keeps the stricter-than-base rule on a flowError'd native arm:
  // an incomplete arm is never "deterministic" even if both passes failed alike.
  const nfTraces = fourTraces('clash-royale', { native: { flowError: 'native died', steps: [] }, nativeAgain: { flowError: 'native died', steps: [] } });
  const oursNf = compareOptInGame({ gameId: 'clash-royale', native: nfTraces[0], nativeAgain: nfTraces[1] });
  assert.equal(oursNf.nativeDeterministic, false);
  assert.equal(oursNf.p0Pass, false);
  assert.deepEqual([...oursNf.missingArms].sort(), ['native', 'nativeAgain']);
});

test('M343 teeth: trace map keys preserve game::arm pairing and canonicalize arm aliases (optin/native_again)', () => {
  const traces = fourTraces('clash-royale');
  const aliased = traces.map((tr) => {
    if (tr.arm === ARM_NATIVE_AGAIN) return { ...tr, arm: 'native_again' };
    return tr;
  });
  const report = buildOptInP0Section({ rawTraces: aliased, games: ['clash-royale'], bundleInjection: INJECTED });
  assert.equal(report.ok, true, 'alias arm names are canonicalized into the same game::arm key');
  assert.equal(report.stats.p0PassedGames, 1);
  // the same arm label from a DIFFERENT game must not satisfy this game's pairing
  const crossGame = [traceFor('boxhead', ARM_NATIVE), traceFor('boxhead', ARM_NATIVE_AGAIN)];
  const cross = buildOptInP0Section({ rawTraces: crossGame, games: ['clash-royale'] });
  assert.equal(cross.ok, false);
  assert.match(cross.gameResults[0].error, /missing trace/);
});


// ---------------------------------------------------------------------------
// onlyReference / onlyAdapted node-set accounting (M357)
// ---------------------------------------------------------------------------

function nodeRootFixture() {
  return {
    node: 'element',
    tag: 'div',
    id: 'app',
    attrs: { class: 'a' },
    rect: { x: 0, y: 10, width: 100, height: 50 },
    children: [{ node: 'text', text: 'hi' }],
  };
}

function rootSetFixture() {
  return { native: nodeRootFixture(), optIn: nodeRootFixture(), optInAgain: nodeRootFixture(), nativeAgain: nodeRootFixture() };
}

function traceWithRoot(gameId, arm, root, stepExtras = {}) {
  return traceFor(gameId, arm, {
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root, screens: {}, probes: {} }, ...stepExtras }],
  });
}

function buildWithRoots(roots, section = {}) {
  return buildOptInP0Section({
    rawTraces: [
      traceWithRoot('clash-royale', ARM_NATIVE, roots.native),
      traceWithRoot('clash-royale', ARM_NATIVE_AGAIN, roots.nativeAgain),
    ],
    games: ['clash-royale'],
    bundleInjection: INJECTED,
    ...section,
  });
}

function projectionSnapshot(report) {
  return report.p0Projection.snapshot;
}

test('M343 teeth: onlyReference/onlyAdapted measure the exact snapshot node-set difference (node/text/attribute/geometry)', () => {
  const identical = projectionSnapshot(buildWithRoots(rootSetFixture()));
  assert.equal(identical.onlyReference, 0);
  assert.equal(identical.onlyAdapted, 0);
  assert.equal(identical.onlyReferenceMeasured, true);
  assert.equal(identical.onlyAdaptedMeasured, true);
  assert.equal(identical.nodeDiffMeasured, true);
  assert.deepEqual(identical.nodeDiffDetail, [{ gameId: 'clash-royale', measured: true, onlyReference: 0, onlyAdapted: 0, reason: null, divergedSteps: [] }]);

  // element node only in the reference arm: 1 onlyReference, 0 onlyAdapted
  const refExtra = rootSetFixture();
  refExtra.native.children.push({ node: 'element', tag: 'span', attrs: {}, children: [] });
  const refExtraSnap = projectionSnapshot(buildWithRoots(refExtra));
  assert.equal(refExtraSnap.onlyReference, 1);
  assert.equal(refExtraSnap.onlyAdapted, 0);
  assert.deepEqual(refExtraSnap.nodeDiffDetail[0].divergedSteps, [{ index: 0, name: 's0', onlyReference: 1, onlyAdapted: 0 }]);

  // element node only in the native-again pass
  const adaptedExtra = rootSetFixture();
  adaptedExtra.nativeAgain.children.push({ node: 'element', tag: 'em', attrs: {} });
  const adaptedExtraSnap = projectionSnapshot(buildWithRoots(adaptedExtra));
  assert.equal(adaptedExtraSnap.onlyReference, 0);
  assert.equal(adaptedExtraSnap.onlyAdapted, 1);

  // text node only in the native-again pass
  const textExtra = rootSetFixture();
  textExtra.nativeAgain.children.push({ node: 'text', text: 'only-adapted' });
  const textExtraSnap = projectionSnapshot(buildWithRoots(textExtra));
  assert.equal(textExtraSnap.onlyReference, 0);
  assert.equal(textExtraSnap.onlyAdapted, 1);

  // text node missing from the native-again pass
  const textMissing = rootSetFixture();
  textMissing.nativeAgain.children = [];
  const textMissingSnap = projectionSnapshot(buildWithRoots(textMissing));
  assert.equal(textMissingSnap.onlyReference, 1);
  assert.equal(textMissingSnap.onlyAdapted, 0);

  // text content change: the reference text node form and the adapted text node form each exist on one side only
  const textChanged = rootSetFixture();
  textChanged.nativeAgain.children[0].text = 'ho';
  const textChangedSnap = projectionSnapshot(buildWithRoots(textChanged));
  assert.equal(textChangedSnap.onlyReference, 1);
  assert.equal(textChangedSnap.onlyAdapted, 1);

  // attribute only on the adapted side: 1/1 (same path, different node signature)
  const attrChanged = rootSetFixture();
  attrChanged.nativeAgain.attrs.class = 'b';
  const attrChangedSnap = projectionSnapshot(buildWithRoots(attrChanged));
  assert.equal(attrChangedSnap.onlyReference, 1);
  assert.equal(attrChangedSnap.onlyAdapted, 1);

  // attribute only on the reference side: 1/1
  const attrAdded = rootSetFixture();
  attrAdded.native.attrs['data-extra'] = '1';
  const attrAddedSnap = projectionSnapshot(buildWithRoots(attrAdded));
  assert.equal(attrAddedSnap.onlyReference, 1);
  assert.equal(attrAddedSnap.onlyAdapted, 1);

  // geometry: strict caliber includes rect in the node signature; ignoreRects=true excludes it
  const rectShift = rootSetFixture();
  rectShift.nativeAgain.rect.y = 10.5;
  const strictRectSnap = projectionSnapshot(buildWithRoots(rectShift));
  assert.equal(strictRectSnap.onlyReference, 1);
  assert.equal(strictRectSnap.onlyAdapted, 1);
  assert.equal(strictRectSnap.ignoreRects, false);
  const relaxedRectReport = buildWithRoots(rectShift, { ignoreRects: true });
  const relaxedRectSnap = projectionSnapshot(relaxedRectReport);
  assert.equal(relaxedRectSnap.ignoreRects, true);
  assert.equal(relaxedRectSnap.onlyReference, 0);
  assert.equal(relaxedRectSnap.onlyAdapted, 0);
  assert.ok(relaxedRectReport.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.ignoreRects: must be false')));

  // two extra adapted nodes: exact count of 2
  const twoExtra = rootSetFixture();
  twoExtra.nativeAgain.children.push({ node: 'text', text: 'x' }, { node: 'text', text: 'y' });
  const twoExtraSnap = projectionSnapshot(buildWithRoots(twoExtra));
  assert.equal(twoExtraSnap.onlyReference, 0);
  assert.equal(twoExtraSnap.onlyAdapted, 2);

  // steps accumulate: step0 reference-only node + step1 adapted-only node => 1/1 across 2 steps
  const step0Native = nodeRootFixture();
  step0Native.children.push({ node: 'element', tag: 'b', attrs: {} });
  const step1Adapted = nodeRootFixture();
  step1Adapted.children.push({ node: 'element', tag: 'i', attrs: {} });
  const multiStep = (arm) => traceFor('clash-royale', arm, {
    steps: [
      { index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: arm === ARM_NATIVE ? step0Native : nodeRootFixture(), screens: {}, probes: {} } },
      { index: 1, name: 's1', action: 'waitMs', ok: true, snapshot: { root: arm === ARM_NATIVE_AGAIN ? step1Adapted : nodeRootFixture(), screens: {}, probes: {} } },
    ],
  });
  const multiReport = buildOptInP0Section({
    rawTraces: [multiStep(ARM_NATIVE), multiStep(ARM_NATIVE_AGAIN)],
    games: ['clash-royale'],
    bundleInjection: INJECTED,
  });
  const multiSnap = projectionSnapshot(multiReport);
  assert.equal(multiSnap.onlyReference, 1);
  assert.equal(multiSnap.onlyAdapted, 1);
  assert.deepEqual(multiSnap.nodeDiffDetail[0].divergedSteps, [
    { index: 0, name: 's0', onlyReference: 1, onlyAdapted: 0 },
    { index: 1, name: 's1', onlyReference: 0, onlyAdapted: 1 },
  ]);
  assert.equal(multiReport.gameResults[0].snapshotDeterministic, false, 'a node divergence also fails the strict snapshot determinism');
  assert.equal(multiReport.p0Projection.snapshot.passed, 0);

  // multi-game sum: clash-royale reference-only node + boxhead adapted-only node => 1/1
  const gameTrace = (gameId, arm) => {
    const root = nodeRootFixture();
    if (gameId === 'clash-royale' && arm === ARM_NATIVE) root.children.push({ node: 'element', tag: 'span', attrs: {} });
    if (gameId === 'boxhead' && arm === ARM_NATIVE_AGAIN) root.children.push({ node: 'text', text: 'extra' });
    return traceWithRoot(gameId, arm, root);
  };
  const games = ['clash-royale', 'boxhead'];
  const multiGameReport = buildOptInP0Section({
    rawTraces: games.flatMap((gameId) => [ARM_NATIVE, ARM_NATIVE_AGAIN].map((arm) => gameTrace(gameId, arm))),
    games,
    bundleInjection: INJECTED,
  });
  const multiGameSnap = projectionSnapshot(multiGameReport);
  assert.equal(multiGameSnap.onlyReference, 1);
  assert.equal(multiGameSnap.onlyAdapted, 1);
  assert.deepEqual(multiGameSnap.nodeDiffDetail.map((d) => [d.gameId, d.measured, d.onlyReference, d.onlyAdapted]), [
    ['clash-royale', true, 1, 0],
    ['boxhead', true, 0, 1],
  ]);

  // returned report is a frozen copy: mutating the input traces afterwards leaves the accounting untouched
  const liveRoots = rootSetFixture();
  const liveTraces = [
    traceWithRoot('clash-royale', ARM_NATIVE, liveRoots.native),
    traceWithRoot('clash-royale', ARM_NATIVE_AGAIN, liveRoots.nativeAgain),
  ];
  const copyReport = buildOptInP0Section({ rawTraces: liveTraces, games: ['clash-royale'], bundleInjection: INJECTED });
  liveTraces[1].steps[0].snapshot.root.children.push({ node: 'text', text: 'mutated-after-build' });
  liveRoots.nativeAgain.children.push({ node: 'element', tag: 'del', attrs: {} });
  assert.equal(copyReport.p0Projection.snapshot.onlyReference, 0);
  assert.equal(copyReport.p0Projection.snapshot.onlyAdapted, 0);
  assert.equal(Object.isFrozen(copyReport.p0Projection.snapshot.nodeDiffDetail), true);
  assert.equal(Object.isFrozen(copyReport.p0Projection.snapshot.nodeDiffDetail[0].divergedSteps), true);
  assert.equal(Object.isFrozen(copyReport.p0Projection.snapshot.truncationDetail), true);
  assert.equal(Object.isFrozen(copyReport.p0Projection.formalSchemaGaps), true);
});

test('M343 teeth: node-set accounting reuses the declared ignored DOM region caliber (random-dice #floaters)', () => {
  const snap = (text) => ({
    root: {
      node: 'element', tag: 'div', id: 'ui', attrs: {},
      children: [
        { node: 'element', tag: 'div', id: 'floaters', attrs: {}, children: [{ node: 'text', text }] },
        { node: 'text', text: 'stable' },
      ],
    },
    screens: {},
    probes: {},
  });
  const trace = (arm, text) => traceFor('random-dice', arm, {
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: snap(text) }],
  });
  const raw = [trace(ARM_NATIVE, 'random-A'), trace(ARM_NATIVE_AGAIN, 'random-D')];
  const withRegion = buildOptInP0Section({ rawTraces: raw, games: ['random-dice'], bundleInjection: INJECTED });
  assert.equal(withRegion.ok, true);
  assert.equal(withRegion.p0Projection.snapshot.onlyReference, 0);
  assert.equal(withRegion.p0Projection.snapshot.onlyAdapted, 0);
  assert.equal(withRegion.p0Projection.snapshot.onlyReferenceMeasured, true);
  const withoutRegion = buildOptInP0Section({ rawTraces: raw, games: ['random-dice'], ignoredDomRegions: [], bundleInjection: INJECTED });
  assert.equal(withoutRegion.ok, false);
  assert.equal(withoutRegion.p0Projection.snapshot.onlyReference, 1, 'reference text node form is no longer ignored');
  assert.equal(withoutRegion.p0Projection.snapshot.onlyAdapted, 1, 'adapted text node form is not in the reference set');
  assert.equal(withoutRegion.p0Projection.snapshot.onlyReferenceMeasured, true);
});

test('M343 teeth: onlyReference/onlyAdapted fail closed (null + measured=false) on missing, incomplete and malformed traces', () => {
  const baseTraces = () => ([
    traceWithRoot('clash-royale', ARM_NATIVE, nodeRootFixture()),
    traceWithRoot('clash-royale', ARM_NATIVE_AGAIN, nodeRootFixture()),
  ]);
  const buildMutated = (mutate) => {
    const traces = baseTraces();
    const next = mutate(traces) || traces;
    return buildOptInP0Section({ rawTraces: next, games: ['clash-royale'], bundleInjection: INJECTED });
  };
  const cases = [
    ['missing native-again trace', (t) => t.filter((x) => x.arm !== ARM_NATIVE_AGAIN), 'nativeAgain:missing-trace'],
    ['missing native-again trace (four-arm evidence required)', (t) => t.filter((x) => x.arm !== ARM_NATIVE_AGAIN), 'nativeAgain:missing-trace'],
    ['native-again trace not an object', (t) => { t[1] = 'garbage'; return t; }, 'nativeAgain:missing-trace'],
    ['flowError on native-again', (t) => { t[1].flowError = 'goto died'; t[1].steps = []; return t; }, 'nativeAgain:flow-error'],
    ['empty steps', (t) => { t[1].steps = []; return t; }, 'nativeAgain:no-steps'],
    ['non-array steps', (t) => { t[1].steps = 'not-an-array'; return t; }, 'nativeAgain:no-steps'],
    ['incomplete arm', (t) => { t[1].completedArm = false; return t; }, 'nativeAgain:incomplete-arm'],
    ['step ok=false on native-again', (t) => { t[1].steps[0].ok = false; return t; }, 'nativeAgain:failed-step'],
    ['snapshot.error on opt-in', (t) => { t[1].steps[0].snapshot = { error: 'snapshot evaluate died' }; return t; }, 'nativeAgain:snapshot-error'],
    ['missing snapshot object', (t) => { delete t[1].steps[0].snapshot; return t; }, 'nativeAgain:snapshot-missing'],
    ['garbled snapshot (string)', (t) => { t[1].steps[0].snapshot = 'garbage'; return t; }, 'nativeAgain:snapshot-missing'],
    ['null root', (t) => { t[1].steps[0].snapshot.root = null; return t; }, 'nativeAgain:snapshot-root-missing@step0'],
    ['array root', (t) => { t[1].steps[0].snapshot.root = []; return t; }, 'nativeAgain:snapshot-root-missing@step0'],
    ['unknown node kind', (t) => { t[1].steps[0].snapshot.root = { node: 'bogus' }; return t; }, 'nativeAgain:malformed-tree:invalid-node-kind@step0'],
    ['missing node kind', (t) => { t[1].steps[0].snapshot.root = { tag: 'div' }; return t; }, 'nativeAgain:malformed-tree:invalid-node-kind@step0'],
    ['children not an array', (t) => { t[1].steps[0].snapshot.root.children = { 0: { node: 'text', text: 'x' } }; return t; }, 'nativeAgain:malformed-tree:children-not-array@step0'],
    ['null child', (t) => { t[1].steps[0].snapshot.root.children.push(null); return t; }, 'nativeAgain:malformed-tree:child-not-object@step0'],
    ['cyclic snapshot root reference', (t) => { const root = t[1].steps[0].snapshot.root; root.children.push(root); return t; }, 'nativeAgain:malformed-tree:cycle@step0'],
    ['over-deep snapshot chain (514 nodes)', (t) => {
      let node = t[1].steps[0].snapshot.root;
      for (let i = 0; i < 513; i += 1) {
        const child = { node: 'element', tag: 'div', attrs: {}, children: [] };
        node.children.push(child);
        node = child;
      }
      return t;
    }, 'nativeAgain:malformed-tree:too-deep@step0'],
    ['step count mismatch', (t) => { t[1].steps.push({ index: 1, name: 's1', action: 'waitMs', ok: true, snapshot: { root: nodeRootFixture(), screens: {}, probes: {} } }); return t; }, 'nativeAgain:step-count-mismatch(2!=1)'],
    ['settleError on opt-in', (t) => { t[1].steps[0].settleError = 'settle crashed'; return t; }, 'nativeAgain:settle-error'],
    ['seekError on opt-in', (t) => { t[1].steps[0].seekError = 'seek crashed'; return t; }, 'nativeAgain:seek-error'],
  ];
  for (const [label, mutate, reasonPrefix] of cases) {
    const report = buildMutated(mutate);
    const snap = report.p0Projection.snapshot;
    assert.equal(snap.onlyReference, null, `${label}: onlyReference must fail closed to null`);
    assert.equal(snap.onlyAdapted, null, `${label}: onlyAdapted must fail closed to null`);
    assert.equal(snap.onlyReferenceMeasured, false, `${label}: onlyReferenceMeasured must be false`);
    assert.equal(snap.onlyAdaptedMeasured, false, `${label}: onlyAdaptedMeasured must be false`);
    assert.equal(snap.nodeDiffMeasured, false, `${label}: nodeDiffMeasured must be false`);
    assert.equal(snap.nodeDiffDetail[0].measured, false, `${label}: per-game detail must be unmeasured`);
    assert.ok(snap.nodeDiffDetail[0].reason.startsWith(reasonPrefix), `${label}: reason=${snap.nodeDiffDetail[0].reason} expected prefix ${reasonPrefix}`);
    assert.ok(report.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.onlyReference: unmeasured')), `${label}: onlyReference gap listed`);
    assert.ok(report.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.onlyAdapted: unmeasured')), `${label}: onlyAdapted gap listed`);
    assert.equal(report.p0Projection.formalSchemaCompliant, false, `${label}: never compliant while unmeasured`);
    assert.equal(report.ok, false, `${label}: a malformed/failed trace can never produce a green report`);
    assert.equal(report.gameResults[0].p0Pass, false, `${label}: game p0Pass must fail closed`);
  }
});

function makeFormalProjection() {
  return {
    games: [...M2_FORMAL_PREFERRED_GAMES],
    snapshot: {
      compared: 2,
      passed: 2,
      onlyReference: 0,
      onlyAdapted: 0,
      onlyReferenceMeasured: true,
      onlyAdaptedMeasured: true,
      truncated: 0,
      ignoreRects: false,
    },
    events: { compared: 2, passed: 2, truncated: 0 },
    pageErrors: {
      perGame: M2_GAMES.map((gameId) => ({
        gameId,
        measured: true,
        pageErrors: 0,
        nonFavicon404: 0,
        unhandledRejections: 0,
        whiteScreens: 0,
        crashes: 0,
      })),
      pageErrorsTotal: 0,
      nonFavicon404Total: 0,
      unhandledRejectionsTotal: 0,
      whiteScreenCount: 0,
      crashCount: 0,
      missingGames: [],
    },
  };
}

test('M343 teeth: optinP0FormalSchemaGaps truth table (M339-aligned) decides formalSchemaCompliant item by item', () => {
  // alignment with the M339 formal schema constants
  assert.deepEqual([...M2_FORMAL_GAMES], [...M2_GAMES]);
  assert.deepEqual([...M2_FORMAL_PREFERRED_GAMES], ['clash-royale', 'boxhead']);
  assert.equal(M2_FORMAL_GAMES.length, 9);

  // fully measured formal projection: zero gaps
  assert.deepEqual(optinP0FormalSchemaGaps(makeFormalProjection()), []);
  // schema compliance is not a gate pass: a measured non-zero onlyReference is schema-valid (the M339 evaluator rejects it, not the schema)
  const measuredNonZero = makeFormalProjection();
  measuredNonZero.snapshot.onlyReference = 3;
  measuredNonZero.snapshot.onlyAdapted = 2;
  assert.deepEqual(optinP0FormalSchemaGaps(measuredNonZero), []);
  // non-measured projection rows fail closed
  assert.deepEqual(optinP0FormalSchemaGaps(null), ['p0Projection: missing or not an object']);
  assert.deepEqual(optinP0FormalSchemaGaps([]), ['p0Projection: missing or not an object']);
  assert.deepEqual(optinP0FormalSchemaGaps(42), ['p0Projection: missing or not an object']);

  const rows = [
    ['games missing preferred boxhead', (p) => { p.games = ['clash-royale']; }, (g) => g === 'p0.games: missing M2 preferred game "boxhead"'],
    ['games unknown id', (p) => { p.games.push('not-a-game'); }, (g) => g.startsWith('p0.games: unknown game "not-a-game"')],
    ['games not an array', (p) => { p.games = 'clash-royale'; }, (g) => g === 'p0.games: missing or not an array'],
    ['games empty', (p) => { p.games = []; }, (g) => g === 'p0.games: empty array'],
    ['games duplicate id', (p) => { p.games.push('clash-royale'); }, (g) => g === 'p0.games: duplicate game "clash-royale"'],
    ['snapshot missing', (p) => { delete p.snapshot; }, (g) => g === 'p0.snapshot: missing or not an object'],
    ['ignoreRects true', (p) => { p.snapshot.ignoreRects = true; }, (g) => g.startsWith('p0.snapshot.ignoreRects: must be false')],
    ['onlyReference null', (p) => { p.snapshot.onlyReference = null; }, (g) => g.startsWith('p0.snapshot.onlyReference: unmeasured')],
    ['onlyReferenceMeasured false', (p) => { p.snapshot.onlyReferenceMeasured = false; }, (g) => g.startsWith('p0.snapshot.onlyReference: unmeasured')],
    ['onlyAdapted negative', (p) => { p.snapshot.onlyAdapted = -1; }, (g) => g.startsWith('p0.snapshot.onlyAdapted: unmeasured')],
    ['onlyAdapted string', (p) => { p.snapshot.onlyAdapted = '0'; }, (g) => g.startsWith('p0.snapshot.onlyAdapted: unmeasured')],
    ['compared 0', (p) => { p.snapshot.compared = 0; }, (g) => g.startsWith('p0.snapshot.compared: must be a positive integer')],
    ['passed > compared', (p) => { p.snapshot.passed = 3; }, (g) => g === 'p0.snapshot.passed: 3 exceeds compared=2'],
    ['snapshot truncated missing', (p) => { delete p.snapshot.truncated; }, (g) => g.startsWith('p0.snapshot.truncated: must be a non-negative integer')],
    ['events missing', (p) => { delete p.events; }, (g) => g === 'p0.events: missing or not an object'],
    ['events compared 0', (p) => { p.events.compared = 0; }, (g) => g.startsWith('p0.events.compared: must be a positive integer')],
    ['events passed > compared', (p) => { p.events.passed = 3; }, (g) => g === 'p0.events.passed: 3 exceeds compared=2'],
    ['events truncated null', (p) => { p.events.truncated = null; }, (g) => g.startsWith('p0.events.truncated: must be a non-negative integer')],
    ['pageErrors missing', (p) => { delete p.pageErrors; }, (g) => g === 'pageErrors: missing or not an object'],
    ['pageErrors perGame missing', (p) => { delete p.pageErrors.perGame; }, (g) => g === 'pageErrors.perGame: missing or not an array'],
    ['channel null', (p) => { p.pageErrors.perGame[0].nonFavicon404 = null; }, (g) => g.startsWith('pageErrors.perGame.clash-royale.nonFavicon404: unmeasured')],
    ['channel missing', (p) => { delete p.pageErrors.perGame[0].whiteScreens; }, (g) => g.startsWith('pageErrors.perGame.clash-royale.whiteScreens: unmeasured')],
    ['per-game measured=false', (p) => { p.pageErrors.perGame[1].measured = false; }, (g) => g.startsWith('pageErrors.perGame.boxhead.measured: must be true')],
    ['9-game sweep entry missing', (p) => { p.pageErrors.perGame = p.pageErrors.perGame.filter((e) => e.gameId !== 'metro-dash'); }, (g) => g.startsWith('pageErrors.perGame.metro-dash: missing')],
    ['total missing', (p) => { delete p.pageErrors.crashCount; }, (g) => g.startsWith('pageErrors.crashCount: missing')],
    ['missingGames non-empty', (p) => { p.pageErrors.missingGames = ['boxhead']; }, (g) => g === 'pageErrors.missingGames: non-empty (boxhead)'],
    ['duplicate per-game entry', (p) => { p.pageErrors.perGame.push({ ...p.pageErrors.perGame[0] }); }, (g) => g === 'pageErrors.perGame.clash-royale: duplicate entry'],
    ['unknown per-game game', (p) => { p.pageErrors.perGame.push({ ...p.pageErrors.perGame[0], gameId: 'not-a-game' }); }, (g) => g.startsWith('pageErrors.perGame.not-a-game: unknown game')],
  ];
  for (const [label, mutate, match] of rows) {
    const projection = makeFormalProjection();
    mutate(projection);
    const gaps = optinP0FormalSchemaGaps(projection);
    assert.ok(gaps.length > 0, `${label}: must produce at least one gap`);
    assert.ok(gaps.some(match), `${label}: no gap matched; got ${JSON.stringify(gaps)}`);
  }
});

test('M343 teeth: buildOptInP0Section derives formalSchemaCompliant from formalSchemaGaps and never loosens it to true with partial pageErrors', () => {
  assert.equal(typeof optinP0FormalSchemaGaps, 'function');
  const report = buildOptInP0Section({ rawTraces: fourTraces('clash-royale'), games: ['clash-royale'], bundleInjection: INJECTED });
  const proj = report.p0Projection;
  // formalSchemaCompliant is derived, not hardcoded: it equals (gaps.length === 0)
  assert.deepEqual(proj.formalSchemaGaps, optinP0FormalSchemaGaps(proj));
  assert.equal(proj.formalSchemaCompliant, proj.formalSchemaGaps.length === 0);
  assert.equal(proj.formalSchemaCompliant, false);
  assert.equal(proj.partialProjection, true);
  // the onlyReference/onlyAdapted accounting is measured and therefore NOT a gap
  assert.equal(proj.snapshot.onlyReference, 0);
  assert.equal(proj.snapshot.onlyAdapted, 0);
  assert.equal(proj.snapshot.onlyReferenceMeasured, true);
  assert.equal(proj.snapshot.onlyAdaptedMeasured, true);
  assert.equal(proj.formalSchemaGaps.some((g) => g.startsWith('p0.snapshot.')), false, 'snapshot section is formal once onlyReference/onlyAdapted are measured');
  // remaining gaps are itemized one by one (pageErrors channels/totals/coverage + preferred games)
  assert.equal(proj.formalSchemaGaps.length, 17);
  assert.ok(proj.formalSchemaGaps.includes('p0.games: missing M2 preferred game "boxhead"'));
  for (const channel of ['nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.ok(proj.formalSchemaGaps.includes(`pageErrors.perGame.clash-royale.${channel}: unmeasured (must be a measured non-negative integer)`), `channel gap ${channel}`);
  }
  for (const total of ['nonFavicon404Total', 'unhandledRejectionsTotal', 'whiteScreenCount', 'crashCount']) {
    assert.ok(proj.formalSchemaGaps.includes(`pageErrors.${total}: missing (must be a non-negative integer)`), `total gap ${total}`);
  }
  for (const gameId of M2_GAMES.filter((id) => id !== 'clash-royale')) {
    assert.ok(proj.formalSchemaGaps.includes(`pageErrors.perGame.${gameId}: missing (formal pageErrors requires the 9-game sweep)`), `missing game gap ${gameId}`);
  }
  // two-game run: still false, no preferred-game gap, 19 gaps
  const two = buildOptInP0Section({ rawTraces: fourTraces('clash-royale').concat(fourTraces('boxhead')), games: ['clash-royale', 'boxhead'], bundleInjection: INJECTED });
  assert.equal(two.p0Projection.formalSchemaCompliant, false);
  assert.equal(two.p0Projection.formalSchemaGaps.length, 19);
  assert.equal(two.p0Projection.formalSchemaGaps.some((g) => g.startsWith('p0.games:')), false);
  assert.equal(two.p0Projection.snapshot.onlyReference, 0);
  assert.equal(two.p0Projection.snapshot.onlyAdapted, 0);
  // markdown renderer is honest about the measured values and the itemized gaps
  const md = renderOptInMarkdownReport(report);
  assert.match(md, /formalSchemaCompliant=false（formalSchemaGaps 17 项）/);
  assert.match(md, /onlyReference=0 onlyAdapted=0/);
  assert.match(md, /正式 schema 缺项（17 项）/);
  assert.match(md, /pageErrors\.perGame\.clash-royale\.nonFavicon404: unmeasured/);
});

test('M155 teeth: detector-error fails closed (behaviorPass/p0Pass/report.ok false) even when both native traces agree', () => {
  const detectorError = { installed: false, present: false, installError: 'readback evaluate failed', tierCounts: null, fallbackEventsByReason: null, stats: null };
  const traces = fourTraces('clash-royale', { native: { optInReadback: detectorError }, nativeAgain: { optInReadback: detectorError } });
  const report = buildOptInP0Section({ rawTraces: traces, games: ['clash-royale'] });
  const g = report.gameResults[0];
  assert.equal(g.nativeDeterministic, true, 'snapshots/events still agree; only the detector errored');
  assert.equal(g.detectorOk, false);
  assert.equal(g.behaviorPass, false, 'detector-error must fail behaviorPass closed');
  assert.equal(g.p0Pass, false, 'detector-error must fail p0Pass closed');
  assert.equal(g.optInInstall.installStatus, 'detector-error');
  assert.equal(g.optInInstall.ok, false);
  assert.equal(g.optInInstall.installError, 'readback evaluate failed');
  assert.equal(g.optInInstallAgain.installStatus, 'detector-error');
  assert.equal(g.optInStats, null);
  assert.equal(report.stats.allDetectorOk, false);
  assert.equal(report.stats.allP0Passed, false);
  assert.equal(report.ok, false, 'detector-error must fail the whole section closed');

  // one arm detector-error is enough (the other arm is clean)
  const oneArmed = buildOptInP0Section({ rawTraces: fourTraces('clash-royale', { native: { optInReadback: detectorError } }), games: ['clash-royale'] });
  assert.equal(oneArmed.gameResults[0].optInInstall.installStatus, 'detector-error');
  assert.equal(oneArmed.gameResults[0].optInInstallAgain.installStatus, 'absent');
  assert.equal(oneArmed.gameResults[0].detectorOk, false);
  assert.equal(oneArmed.gameResults[0].p0Pass, false);
  assert.equal(oneArmed.ok, false);

  const direct = compareOptInGame({ gameId: 'clash-royale', native: traces[0], nativeAgain: traces[1] });
  assert.equal(direct.detectorOk, false);
  assert.equal(direct.behaviorPass, false);
  assert.equal(direct.p0Pass, false);
});

test('M155 teeth: readOptinReadbackInPage evaluate throwing -> detector-error trace -> p0Pass/report.ok false', async () => {
  const { browser } = fakeBrowserFor({
    evaluate(name) {
      if (name === 'readOptinReadbackInPage') throw new Error('readback evaluate exploded');
      return undefined;
    },
  });
  const payload = { snapshotScript: 'function snapshotInPage(){return {};}', serverUrl: 'http://127.0.0.1:1' };
  const game = tinyGame();
  const nativeTrace = await runTrajectoryArm({ arm: 'native', game, browser, payload });
  const nativeAgainTrace = await runTrajectoryArm({ arm: 'native-again', game, browser, payload });
  for (const trace of [nativeTrace, nativeAgainTrace]) {
    assert.equal(trace.optInInstall.installStatus, 'detector-error');
    assert.equal(trace.optInArmOk, false);
    assert.equal(trace.installStatus, 'detector-error');
    assert.match(String(trace.optInReadback.installError), /readback evaluate exploded/);
    assert.match(String(trace.installError), /readback evaluate exploded/);
  }
  const cmp = compareOptInGame({ gameId: 'clash-royale', native: nativeTrace, nativeAgain: nativeAgainTrace });
  assert.equal(cmp.optInInstall.installStatus, 'detector-error');
  assert.equal(cmp.optInInstallAgain.installStatus, 'detector-error');
  assert.equal(cmp.optInInstall.ok, false);
  assert.equal(cmp.detectorOk, false);
  assert.equal(cmp.behaviorPass, false);
  assert.equal(cmp.p0Pass, false);

  const report = buildOptInP0Section({ rawTraces: [nativeTrace, nativeAgainTrace], games: ['clash-royale'] });
  assert.equal(report.ok, false);
  assert.equal(report.stats.allP0Passed, false);
  assert.equal(report.stats.allDetectorOk, false);
  assert.equal(report.gameResults[0].p0Pass, false);
  assert.equal(report.gameResults[0].behaviorPass, false);
  assert.equal(report.gameResults[0].detectorOk, false);
  assert.equal(report.gameResults[0].optInInstall.installStatus, 'detector-error');
  assert.equal(report.gameResults[0].optInInstallAgain.installStatus, 'detector-error');
});

test('M155 teeth: trace verdict falls back to stored optInInstall without dropping detector-error/unknown-arm', () => {
  const withoutReadback = (arm, stored) => {
    const t = traceFor('clash-royale', arm);
    delete t.optInReadback;
    t.optInInstall = stored;
    t.optInStats = null;
    return t;
  };
  const detStored = (arm) => ({
    arm, installStatus: 'detector-error', ok: false, installed: false, present: false,
    installError: 'boom', tierCounts: null, fallbackEventsByReason: null, stats: null, problems: ['detector-error'],
  });
  const detCmp = compareOptInGame({
    gameId: 'clash-royale',
    native: withoutReadback(ARM_NATIVE, detStored('native')),
    nativeAgain: withoutReadback(ARM_NATIVE_AGAIN, detStored('native-again')),
  });
  assert.equal(detCmp.optInInstall.installStatus, 'detector-error');
  assert.equal(detCmp.optInInstall.ok, false);
  assert.equal(detCmp.optInInstall.installError, 'boom');
  assert.equal(detCmp.optInInstallAgain.installStatus, 'detector-error');
  assert.equal(detCmp.detectorOk, false);
  assert.equal(detCmp.p0Pass, false);

  const unknownStored = (arm, label) => ({
    arm: label, installStatus: 'unknown-arm', ok: false, installed: false, present: false,
    installError: 'unknown-arm: retired', tierCounts: null, fallbackEventsByReason: null, stats: null, problems: ['unknown-arm'],
  });
  const unknownCmp = compareOptInGame({
    gameId: 'clash-royale',
    native: withoutReadback(ARM_NATIVE, unknownStored('native', 'opt-in')),
    nativeAgain: withoutReadback(ARM_NATIVE_AGAIN, unknownStored('native-again', 'opt-in-again')),
  });
  assert.equal(unknownCmp.optInInstall.installStatus, 'unknown-arm');
  assert.equal(unknownCmp.optInInstall.ok, false);
  assert.equal(unknownCmp.optInInstall.arm, 'opt-in');
  assert.equal(unknownCmp.optInInstallAgain.installStatus, 'unknown-arm');
  assert.equal(unknownCmp.optInInstallAgain.arm, 'opt-in-again');
  assert.equal(unknownCmp.detectorOk, false);
  assert.equal(unknownCmp.p0Pass, false);

  const absentStored = (arm) => ({
    arm, installStatus: 'absent', ok: true, installed: false, present: false,
    installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null, problems: [],
  });
  const absentCmp = compareOptInGame({
    gameId: 'clash-royale',
    native: withoutReadback(ARM_NATIVE, absentStored('native')),
    nativeAgain: withoutReadback(ARM_NATIVE_AGAIN, absentStored('native-again')),
  });
  assert.equal(absentCmp.optInInstall.installStatus, 'absent');
  assert.equal(absentCmp.optInInstallAgain.installStatus, 'absent');
  assert.equal(absentCmp.detectorOk, true);
  assert.equal(absentCmp.p0Pass, true);
});
