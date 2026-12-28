import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TierController,
  defaultClock,
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
  L3_RING_SIZE,
} from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

// Invariant hardening for the public TierController contract (M1171).
// Every hostile input must fail with the module's documented TypeError /
// RangeError vocabularies, never leak an alien error (throwing getter,
// Symbol-to-string coercion, hostile toString/valueOf), never consume a
// clock tick or mutate metrics/state for rejected calls, and never let a
// malformed injected metrics object corrupt the shared counters.

function makeTc(metrics = createMetrics(), clock = () => 0) {
  return { tc: new TierController({ clock, metrics }), metrics };
}

function handle(slotId) {
  return { slotId };
}

// Metrics-shaped shell whose counters are not finite numbers. The shared
// counter object is mutated by `+= 1` throughout the module, so the
// constructor must reject a shell it cannot safely increment.
function shellMetrics(tierCounts) {
  return { tierCounts, recordFallback() {} };
}

test('invariant: constructor rejects nullish / non-object options and hostile option getters with TypeError', () => {
  const metrics = createMetrics();
  for (const bad of [null, 42, 'opts', true, Symbol('o'), () => {}]) {
    assert.throws(
      () => new TierController(bad),
      TypeError,
      `options ${Object.prototype.toString.call(bad)} must throw TypeError`,
    );
  }

  const throwingClock = { metrics };
  Object.defineProperty(throwingClock, 'clock', {
    enumerable: true,
    get() { throw new Error('bang-clock-get'); },
  });
  assert.throws(() => new TierController(throwingClock), TypeError);

  const throwingMetrics = { clock: () => 0 };
  Object.defineProperty(throwingMetrics, 'metrics', {
    enumerable: true,
    get() { throw new Error('bang-metrics-get'); },
  });
  assert.throws(() => new TierController(throwingMetrics), TypeError);

  const bomb = new Proxy({}, {
    get() { throw new Error('bang-proxy-get'); },
    ownKeys() { throw new Error('bang-proxy-keys'); },
    getOwnPropertyDescriptor() { throw new Error('bang-proxy-desc'); },
  });
  assert.throws(() => new TierController(bomb), TypeError);
});

test('invariant: constructor rejects metrics shells it cannot increment (missing / non-finite counters)', () => {
  const clock = () => 0;
  const badShells = [
    {},
    { tierCounts: null, recordFallback() {} },
    { tierCounts: 7, recordFallback() {} },
    shellMetrics({}),
    shellMetrics({ l1: 0 }),
    shellMetrics({ l1: 0, l2: 0, l3: 0, pinnedComponents: 0 }),
    shellMetrics({ l1: 'x', l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 }),
    shellMetrics({ l1: NaN, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 }),
    shellMetrics({ l1: 0, l2: Infinity, l3: 0, pinnedComponents: 0, circuitOpened: 0 }),
    shellMetrics({ l1: 0, l2: 0, l3: 0, pinnedComponents: -1, circuitOpened: 0 }),
    shellMetrics({ l1: 0, l2: 0, l3: 0, pinnedComponents: 1.5, circuitOpened: 0 }),
    shellMetrics({ l1: 0, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 'x' }),
    shellMetrics({ l1: 0n, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 }),
    // Throwing getter on a required counter.
    (() => {
      const tierCounts = { l1: 0, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 };
      Object.defineProperty(tierCounts, 'l2', {
        enumerable: true,
        get() { throw new Error('bang-tierCounts-l2'); },
      });
      return shellMetrics(tierCounts);
    })(),
    // Throwing getter on recordFallback itself.
    (() => {
      const m = { tierCounts: { l1: 0, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 } };
      Object.defineProperty(m, 'recordFallback', {
        enumerable: true,
        get() { throw new Error('bang-recordFallback-get'); },
      });
      return m;
    })(),
    // Frozen tierCounts cannot be incremented; writing would silently fail
    // in sloppy mode and throw in strict mode later. Reject up front.
    (() => {
      const tierCounts = Object.freeze({ l1: 0, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 });
      return shellMetrics(tierCounts);
    })(),
  ];
  for (const bad of badShells) {
    assert.throws(
      () => new TierController({ clock, metrics: bad }),
      TypeError,
      'malformed metrics shell must throw TypeError at construction',
    );
  }

  // Non-finite / negative circuitOpened is rejected the same way.
  for (const value of [NaN, Infinity, -1, 1.5, 'x']) {
    assert.throws(
      () => new TierController({
        clock,
        metrics: shellMetrics({ l1: 0, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: value }),
      }),
      TypeError,
      `circuitOpened ${String(value)} must throw TypeError`,
    );
  }

  // A well-formed minimal shell (only the counters TierController writes)
  // stays valid: recordTier increments, detach decrements pinnedComponents
  // clamped at zero, and no transition keys are required.
  const minimal = shellMetrics({ l1: 0, l2: 0, l3: 0, pinnedComponents: 0, circuitOpened: 0 });
  const tc = new TierController({ clock, metrics: minimal });
  tc.recordTier(handle(1), 3, FALLBACK_REASON_CODES.OTHER);
  assert.equal(minimal.tierCounts.l3, 1);
  assert.equal(minimal.tierCounts.circuitOpened, 0);
  const pinnedState = tc.attach(handle(1));
  pinnedState.pinned = true;
  assert.equal(tc.detach(handle(1)), true);
  assert.equal(minimal.tierCounts.pinnedComponents, 0, 'detach clamp keeps pinnedComponents at 0, never negative');
});

test('invariant: handle resolution reads slotId once and never invokes hostile traps or getters', () => {
  const { tc } = makeTc();

  // Throwing slotId getter -> documented TypeError, no alien error leak.
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'slotId', {
    enumerable: true,
    get() { throw new Error('bang-slotId-get'); },
  });
  assert.throws(() => tc.recordTier(throwingGetter, 1), TypeError);
  assert.throws(() => tc.isPinned(throwingGetter), TypeError);
  assert.throws(() => tc.getState(throwingGetter), TypeError);
  assert.throws(() => tc.detach(throwingGetter), TypeError);
  assert.throws(() => tc.attach(throwingGetter), TypeError);
  assert.throws(() => tc.recordBlocked(throwingGetter), TypeError);

  // Proxy whose get trap throws / whose has and ownKeys traps throw.
  const bombGet = new Proxy({}, {
    get() { throw new Error('bang-proxy-get'); },
    ownKeys() { throw new Error('bang-proxy-keys'); },
    getOwnPropertyDescriptor() { throw new Error('bang-proxy-desc'); },
  });
  assert.throws(() => tc.recordTier(bombGet, 1), TypeError);

  // A proxy whose slotId is readable through `get` stays usable even when
  // unrelated traps throw: resolution must only read `slotId` once and
  // never trigger `has` / `ownKeys` / descriptor lookups.
  let trapHits = 0;
  const bombHasKeys = new Proxy({ slotId: 9 }, {
    has() { trapHits += 1; throw new Error('bang-proxy-has'); },
    ownKeys() { trapHits += 1; throw new Error('bang-proxy-keys'); },
    getOwnPropertyDescriptor() { trapHits += 1; throw new Error('bang-proxy-desc'); },
  });
  assert.doesNotThrow(() => tc.recordTier(bombHasKeys, 1));
  assert.equal(trapHits, 0, 'handle resolution must not invoke has/ownKeys/descriptor traps');
  assert.ok(tc.getState(handle(9)));

  // Getter that returns a different slotId on every read: the controller
  // must snapshot exactly one read (TOCTOU) and key state by that read.
  let reads = 0;
  const flipFlop = {};
  Object.defineProperty(flipFlop, 'slotId', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 31 : 32;
    },
  });
  const res = tc.recordTier(flipFlop, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(res.tier, 3);
  assert.equal(reads, 1, 'slotId must be read exactly once per call');
  assert.equal(tc.getState(handle(31)).l3FallbackCount, 1);
  assert.equal(tc.getState(handle(32)), null);
});

test('invariant: recordTier validates tier, reasonCode and handle before reading the clock', () => {
  let clockCalls = 0;
  const metrics = createMetrics();
  const tc = new TierController({
    clock: () => {
      clockCalls += 1;
      return 0;
    },
    metrics,
  });
  const before = metrics.snapshot();

  const alienTiers = [0, 4, -1, 1.5, NaN, Infinity, '1', '3', true, null, undefined, 1n, Symbol('t'), [], {}];
  for (const tier of alienTiers) {
    assert.throws(
      () => tc.recordTier(handle(5), tier),
      RangeError,
      `tier ${Object.prototype.toString.call(tier)} must throw RangeError`,
    );
  }

  const alienReasons = [-1, 12, 999, 1.5, NaN, Infinity, -Infinity, '5', '0', true, false, null, 5n, Symbol('r'), [], {}];
  for (const reason of alienReasons) {
    assert.throws(
      () => tc.recordTier(handle(5), 1, reason),
      RangeError,
      `reasonCode ${Object.prototype.toString.call(reason)} must throw RangeError`,
    );
  }

  // Object tier/reason with throwing coercion must not leak alien errors
  // while building the RangeError message.
  const hostileTier = {
    valueOf() { throw new Error('bang-tier-valueOf'); },
    toString() { throw new Error('bang-tier-toString'); },
    [Symbol.toPrimitive]() { throw new Error('bang-tier-toPrimitive'); },
  };
  assert.throws(() => tc.recordTier(handle(5), hostileTier), RangeError);
  const hostileReason = {
    valueOf() { throw new Error('bang-reason-valueOf'); },
    toString() { throw new Error('bang-reason-toString'); },
    [Symbol.toPrimitive]() { throw new Error('bang-reason-toPrimitive'); },
  };
  assert.throws(() => tc.recordTier(handle(5), 2, hostileReason), RangeError);

  // Invalid handle is rejected before the clock is consumed as well.
  assert.throws(() => tc.recordTier(handle(0), 3, FALLBACK_REASON_CODES.OTHER), TypeError);
  assert.throws(() => tc.recordTier(null, 3, FALLBACK_REASON_CODES.OTHER), TypeError);

  assert.equal(clockCalls, 0, 'no rejected recordTier call may consume a clock tick');
  assert.deepEqual(metrics.snapshot(), before, 'no rejected recordTier call may mutate metrics');
  assert.equal(tc.getState(handle(5)), null, 'no rejected recordTier call may create state');
});

test('invariant: clock results are fully validated before any mutation (no partial writes on alien returns)', () => {
  const hostileReturns = [
    NaN,
    Infinity,
    -Infinity,
    '12',
    null,
    undefined,
    true,
    3n,
    Symbol('clk'),
    [],
    {},
    { valueOf() { throw new Error('bang-clock-valueOf'); }, toString() { throw new Error('bang-clock-toString'); } },
    { [Symbol.toPrimitive]() { throw new Error('bang-clock-toPrimitive'); } },
  ];
  for (const bad of hostileReturns) {
    const metrics = createMetrics();
    const tc = new TierController({ clock: () => bad, metrics });
    assert.throws(
      () => tc.recordTier(handle(7), 3, FALLBACK_REASON_CODES.OTHER),
      TypeError,
      `clock returning ${Object.prototype.toString.call(bad)} must throw TypeError`,
    );
    assert.equal(tc.getState(handle(7)), null, 'failed clock must not create state');
    assert.deepEqual(metrics.snapshot().tierCounts, createMetrics().snapshot().tierCounts);
    assert.equal(metrics.snapshot().fallbackCounts[FALLBACK_REASON_CODES.OTHER], 0);
  }

  // A clock that throws must surface as TypeError, not the alien error.
  const throwing = new TierController({
    clock() { throw new Error('bang-clock-throw'); },
    metrics: createMetrics(),
  });
  assert.throws(() => throwing.recordTier(handle(7), 3, FALLBACK_REASON_CODES.OTHER), TypeError);
  assert.equal(throwing.getState(handle(7)), null);
});

test('invariant: getState never throws for bad clocks and reports a zero window', () => {
  // Throwing clock.
  {
    const tc = new TierController({
      clock() { throw new Error('bang-clock-throw'); },
      metrics: createMetrics(),
    });
    tc.attach(handle(3));
    let state;
    assert.doesNotThrow(() => {
      state = tc.getState(handle(3));
    });
    assert.ok(state);
    assert.equal(state.l3EventsInWindow, 0);
    assert.equal(state.currentTier, 1);
  }

  // Non-finite / alien clock returns.
  for (const bad of [NaN, Infinity, -Infinity, '12', null, Symbol('c'), { toString() { throw new Error('bang-ts'); } }]) {
    const tc = new TierController({ clock: () => bad, metrics: createMetrics() });
    tc.attach(handle(3));
    const state = tc.getState(handle(3));
    assert.equal(state.l3EventsInWindow, 0, `clock ${Object.prototype.toString.call(bad)} must yield a zero window`);
    assert.equal(state.pinned, false);
  }

  // Unknown handles stay null regardless of the clock.
  const tc = new TierController({
    clock() { throw new Error('bang-clock-throw'); },
    metrics: createMetrics(),
  });
  assert.equal(tc.getState(handle(404)), null);
});

test('invariant: recordBlocked leaves state and metrics untouched when the metrics sink throws', () => {
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => 0, metrics });
  tc.attach(handle(2));
  tc.recordTier(handle(2), 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  const stateBefore = tc.getState(handle(2));
  const snapBefore = metrics.snapshot();

  const original = metrics.recordFallback;
  metrics.recordFallback = () => {
    throw new Error('bang-recordFallback');
  };
  try {
    assert.throws(() => tc.recordBlocked(handle(2)), TypeError);
  } finally {
    metrics.recordFallback = original;
  }
  assert.deepEqual(tc.getState(handle(2)), stateBefore, 'blockedAttempts must not advance when the sink throws');
  assert.deepEqual(metrics.snapshot(), snapBefore, 'l3 counter must not advance when the sink throws');

  // The controller recovers once the sink is healthy again.
  const res = tc.recordBlocked(handle(2));
  assert.equal(res.blocked, true);
  assert.equal(tc.getState(handle(2)).blockedAttempts, stateBefore.blockedAttempts + 1);
});

test('invariant: recordTier never half-applies a transition when the metrics sink throws mid-write', () => {
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => 0, metrics });
  tc.attach(handle(4));
  const stateBefore = tc.getState(handle(4));
  const snapBefore = metrics.snapshot();

  const original = metrics.recordFallback;
  metrics.recordFallback = () => {
    throw new Error('bang-recordFallback');
  };
  try {
    assert.throws(() => tc.recordTier(handle(4), 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED), TypeError);
    assert.throws(() => tc.recordTier(handle(4), 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL), TypeError);
  } finally {
    metrics.recordFallback = original;
  }

  assert.deepEqual(tc.getState(handle(4)), stateBefore, 'currentTier / ring / counts must be untouched on sink failure');
  assert.deepEqual(metrics.snapshot(), snapBefore, 'tier counters must be rolled back on sink failure');

  // And a healthy retry applies exactly once.
  const res = tc.recordTier(handle(4), 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(res.tier, 3);
  assert.equal(tc.getState(handle(4)).currentTier, 3);
  assert.equal(tc.getState(handle(4)).l3FallbackCount, 1);
  assert.equal(metrics.snapshot().tierCounts.l3, snapBefore.tierCounts.l3 + 1);
});

test('invariant: detach tolerates hostile pinned counter writes without corrupting the counter', () => {
  // pinnedComponents held a non-number before detach: detach must reset it
  // to a finite non-negative value instead of propagating NaN / null.
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => 0, metrics });
  metrics.tierCounts.pinnedComponents = 'x';
  const st = tc.attach(handle(6));
  st.pinned = true;
  assert.equal(tc.detach(handle(6)), true);
  assert.equal(metrics.tierCounts.pinnedComponents, 0);
  assert.equal(metrics.tierCounts.circuitResets, 1);

  const metrics2 = createMetrics();
  const tc2 = new TierController({ clock: () => 0, metrics: metrics2 });
  metrics2.tierCounts.pinnedComponents = NaN;
  const st2 = tc2.attach(handle(6));
  st2.pinned = true;
  assert.equal(tc2.detach(handle(6)), true);
  assert.equal(metrics2.tierCounts.pinnedComponents, 0);
});

test('invariant r2: constructor reads the clock option exactly once and validates the stored value', () => {
  const metrics = createMetrics();
  let reads = 0;
  const flipFlopClock = {};
  Object.defineProperty(flipFlopClock, 'clock', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? () => 0 : 42;
    },
  });
  const tc = new TierController({ ...flipFlopClock, metrics });
  assert.equal(reads, 1, 'clock option must be read exactly once at construction');
  assert.equal(typeof tc.clock, 'function');
  assert.equal(tc.clock(), 0);

  let throwingReads = 0;
  const throwingSecond = {};
  Object.defineProperty(throwingSecond, 'clock', {
    enumerable: true,
    get() {
      throwingReads += 1;
      if (throwingReads === 1) return () => 0;
      throw new Error('bang-second-clock-read');
    },
  });
  const tc2 = new TierController({ ...throwingSecond, metrics: createMetrics() });
  assert.equal(throwingReads, 1);
  assert.equal(typeof tc2.clock, 'function');

  for (const bad of [42, 'clock', null, true, {}, Symbol('clock')]) {
    assert.throws(() => new TierController({ clock: bad, metrics: createMetrics() }), TypeError);
  }
});

test('invariant r2: tier-3 pin-counter failure restores L3 state, ring and metrics atomically', () => {
  let now = 0;
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => now, metrics });
  const h = handle(21);
  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  }
  const stateBefore = tc.getState(h);
  const snapBefore = metrics.snapshot();

  const descriptor = Object.getOwnPropertyDescriptor(metrics.tierCounts, 'pinnedComponents');
  Object.defineProperty(metrics.tierCounts, 'pinnedComponents', {
    configurable: true,
    enumerable: descriptor.enumerable,
    get() { return 0; },
    set() { throw new Error('bang-pin-set'); },
  });
  now = 50;
  try {
    assert.throws(() => tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED), TypeError);
  } finally {
    Object.defineProperty(metrics.tierCounts, 'pinnedComponents', descriptor);
  }
  assert.deepEqual(tc.getState(h), stateBefore, 'pin failure must roll back l3 counts, reason counts, ring and currentTier');
  assert.deepEqual(metrics.snapshot(), snapBefore, 'pin failure must roll back tier and pin counters');

  const retry = tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(retry.pinnedL3, true);
  assert.equal(retry.circuitOpened, true);
  assert.equal(tc.getState(h).l3FallbackCount, stateBefore.l3FallbackCount + 1);
  assert.equal(metrics.snapshot().tierCounts.l3, snapBefore.tierCounts.l3 + 1);
  assert.equal(metrics.snapshot().tierCounts.circuitOpened, snapBefore.tierCounts.circuitOpened + 1);
  assert.equal(metrics.snapshot().tierCounts.pinnedComponents, snapBefore.tierCounts.pinnedComponents + 1);
});

test('invariant r2: circuitOpened pin failure restores L3 state and its already-written tier counters', () => {
  let now = 0;
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => now, metrics });
  const h = handle(22);
  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  }
  const stateBefore = tc.getState(h);
  const snapBefore = metrics.snapshot();

  const descriptor = Object.getOwnPropertyDescriptor(metrics.tierCounts, 'circuitOpened');
  Object.defineProperty(metrics.tierCounts, 'circuitOpened', {
    configurable: true,
    enumerable: descriptor.enumerable,
    get() { return 0; },
    set() { throw new Error('bang-circuit-opened-set'); },
  });
  now = 50;
  try {
    assert.throws(() => tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED), TypeError);
  } finally {
    Object.defineProperty(metrics.tierCounts, 'circuitOpened', descriptor);
  }
  assert.deepEqual(tc.getState(h), stateBefore);
  assert.deepEqual(metrics.snapshot(), snapBefore);
});

test('invariant r2: recordTier/recordBlocked self-heal post-construction poisoned tier counters instead of propagating them', () => {
  const metrics = createMetrics();
  let now = 0;
  const tc = new TierController({ clock: () => now, metrics });
  const h = handle(23);
  metrics.tierCounts.l3 = 'x';
  tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(metrics.tierCounts.l3, 1);
  metrics.tierCounts.l3 = 1.5;
  tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(metrics.tierCounts.l3, 1, 'fractional poison must self-heal to 0+1, never 2.5');
  metrics.tierCounts.l3 = NaN;
  tc.recordBlocked(h);
  assert.equal(metrics.tierCounts.l3, 1, 'recordBlocked must self-heal NaN the same way');

  const metrics2 = createMetrics();
  const tc2 = new TierController({ clock: () => 0, metrics: metrics2 });
  metrics2.tierCounts.l1 = 'x';
  metrics2.tierCounts.l1ToL3 = 'x';
  tc2.recordTier(handle(24), 3, FALLBACK_REASON_CODES.OTHER);
  assert.equal(metrics2.tierCounts.l3, 1);
  assert.equal(metrics2.tierCounts.l1ToL3, 1, 'transition counters self-heal on first use');

  const metrics3 = createMetrics();
  const tc3 = new TierController({ clock: () => 0, metrics: metrics3 });
  metrics3.tierCounts.l3 = 0;
  metrics3.tierCounts.l3 = -7;
  tc3.recordTier(handle(25), 3, FALLBACK_REASON_CODES.OTHER);
  assert.equal(metrics3.tierCounts.l3, 1, 'negative poison self-heals to 0+1');
});

test('invariant r2: recordTier validates per-instance L3 state fields before mutating', () => {
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => 0, metrics });
  const h = handle(26);
  const state = tc.attach(h);
  state.l3FallbackCount = 'x';
  state.ringPtr = 99;
  const snapBefore = metrics.snapshot();
  assert.throws(() => tc.recordTier(h, 3, FALLBACK_REASON_CODES.OTHER), TypeError);
  assert.deepEqual(metrics.snapshot(), snapBefore, 'poisoned state fields must fail before any metrics write');
});

test('invariant r2: public constants and documented happy-path behavior are unchanged', () => {
  assert.equal(L3_WINDOW_MS, 1000);
  assert.equal(L3_PIN_THRESHOLD, 5);
  assert.equal(L3_RING_SIZE, 6);
  assert.equal(typeof defaultClock(), 'number');
  assert.ok(Number.isFinite(defaultClock()));

  let now = 0;
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => now, metrics });
  const h = handle(11);

  // Tier 1 and tier 2 records.
  assert.deepEqual(tc.recordTier(h, 1), { tier: 1, reasonCode: 0, pinnedL3: false, circuitOpened: false });
  const l2 = tc.recordTier(h, 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(l2.tier, 2);
  assert.equal(l2.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(metrics.snapshot().tierCounts.l1ToL2, 1);

  // Six L3 fallbacks inside 1s pin on the sixth.
  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    const res = tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    assert.equal(res.pinnedL3, false);
    assert.equal(res.circuitOpened, false);
  }
  now = 50;
  const sixth = tc.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(sixth.l3EventsInWindow, 6);
  assert.equal(tc.isPinned(h), true);
  assert.equal(tc.pinnedCount, 1);
  assert.equal(metrics.snapshot().tierCounts.pinnedComponents, 1);

  // Blocked attempts while pinned.
  const blocked = tc.recordBlocked(h);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(tc.getState(h).blockedAttempts, 1);

  // Detach releases the pin exactly once.
  assert.equal(tc.detach(h), true);
  assert.equal(tc.detach(h), false);
  assert.equal(tc.getState(h), null);
  assert.equal(tc.pinnedCount, 0);
  assert.equal(metrics.snapshot().tierCounts.pinnedComponents, 0);
  assert.equal(metrics.snapshot().tierCounts.circuitResets, 1);
});
