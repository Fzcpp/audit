import test from 'node:test';
import assert from 'node:assert/strict';

import { createFallbackPolicy } from '../../src/fallback-policy/policy.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

function makeHarness(options = {}) {
  let now = 0;
  const transitions = [];
  const sinkEvents = [];
  const policy = createFallbackPolicy({
    windowMs: 1000,
    recoveryCooldownMs: 1000,
    recoverySuccessThreshold: 2,
    ...options,
    clock: () => now,
    onTransition: (event) => {
      transitions.push(event);
      if (typeof options.onTransition === 'function') options.onTransition(event);
    },
    metricsSink: (event) => {
      sinkEvents.push(event);
    },
  });
  return {
    policy,
    transitions,
    sinkEvents,
    set(value) {
      now = value;
    },
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

function trip(policy, id) {
  for (let i = 0; i < 6; i += 1) {
    policy.classifyResult(id, { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  }
  assert.equal(policy.isPinned(id), true);
}

test('invariant: hostile result getters degrade to absent fields instead of throwing alien errors (M1139-1)', () => {
  const { policy } = makeHarness();

  const hostileTier = {};
  Object.defineProperty(hostileTier, 'tier', {
    enumerable: true,
    get() { throw new Error('bang-tier'); },
  });
  assert.doesNotThrow(() => policy.classifyResult('hostile-tier', hostileTier));
  assert.equal(policy.getState('hostile-tier').currentTier, 1);

  const hostileOk = {};
  Object.defineProperty(hostileOk, 'ok', {
    enumerable: true,
    get() { throw new Error('bang-ok'); },
  });
  Object.defineProperty(hostileOk, 'tier', { enumerable: true, value: 1 });
  assert.doesNotThrow(() => policy.classifyResult('hostile-ok', hostileOk));
  assert.equal(policy.getState('hostile-ok').currentTier, 1);

  const hostileReasonCode = {};
  Object.defineProperty(hostileReasonCode, 'reasonCode', {
    enumerable: true,
    get() { throw new Error('bang-code'); },
  });
  Object.defineProperty(hostileReasonCode, 'tier', { enumerable: true, value: 2 });
  assert.doesNotThrow(() => policy.classifyResult('hostile-code', hostileReasonCode));
  assert.equal(policy.getState('hostile-code').reasonCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);

  const hostileChanged = { tier: 1, reasonCode: 0 };
  Object.defineProperty(hostileChanged, 'changed', {
    enumerable: true,
    get() { throw new Error('bang-changed'); },
  });
  const r = policy.classifyResult('hostile-changed', hostileChanged);
  assert.equal(r.changed, false, 'throwing changed getter degrades to false');

  const hostileReason = { tier: 3 };
  Object.defineProperty(hostileReason, 'reason', {
    enumerable: true,
    get() { throw new Error('bang-reason'); },
  });
  Object.defineProperty(hostileReason, 'reasonCode', { enumerable: true, value: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  const rr = policy.classifyResult('hostile-reason', hostileReason);
  assert.equal(rr.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(rr.reason, 'BRIDGE_REJECT');

  // A proxy whose every get throws must classify as a plain tier-1 result.
  const bomb = new Proxy({}, {
    get() { throw new Error('bang-proxy-get'); },
    ownKeys() { throw new Error('bang-proxy-keys'); },
    getOwnPropertyDescriptor() { throw new Error('bang-proxy-desc'); },
  });
  assert.doesNotThrow(() => policy.classifyResult('bomb', bomb));
  assert.equal(policy.getState('bomb').currentTier, 1);
});

test('invariant: non-number/string reasonCode values throw RangeError instead of silently mapping to a tier (M1139-2)', () => {
  const { policy } = makeHarness();
  const alien = [true, false, 7n, Symbol('x'), [], {}, () => 1];
  for (const value of alien) {
    assert.throws(
      () => policy.classifyResult('a', { tier: 2, reasonCode: value }),
      RangeError,
      `reasonCode ${Object.prototype.toString.call(value)} must throw RangeError`,
    );
  }
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: true }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: '1e2' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: '.5' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: 'Infinity' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: '9007199254740993' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: '00099' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: NaN }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: Infinity }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: 2 ** 53 }), RangeError);
});

test('invariant: -0 reasonCode normalizes to +0 and never seeds NaN counters (M1139-3)', () => {
  const { policy } = makeHarness();
  const r = policy.classifyResult('a', { tier: 1, reasonCode: -0 });
  assert.ok(Object.is(r.reasonCode, 0), 'reasonCode -0 must surface as +0');
  const st = policy.getState('a');
  assert.equal(st.reasonCounts.length, 12);
  assert.ok(st.reasonCounts.every((n) => Number.isFinite(n) && !Object.is(n, -0)), 'counters stay finite +0');
  assert.equal(st.lastReasonCode, 0);
});

test('invariant: hostile clock surfaces one consistent TypeError from every read path (M1139-4)', () => {
  const throwing = createFallbackPolicy({
    clock: () => { throw new Error('clock boom'); },
  });
  assert.throws(() => throwing.snapshot(), TypeError);
  assert.throws(() => throwing.classifyResult('a', { tier: 1 }), TypeError);
  assert.equal(throwing.isPinned('untracked'), false, 'untracked isPinned never consults the clock');
  assert.equal(throwing.getState('untracked'), null, 'untracked getState never consults the clock');

  const nanClock = createFallbackPolicy({ clock: () => NaN });
  assert.throws(() => nanClock.snapshot(), TypeError);
  const negInf = createFallbackPolicy({ clock: () => -Infinity });
  assert.throws(() => negInf.snapshot(), TypeError);
  const boxed = createFallbackPolicy({ clock: () => new Number(5) });
  assert.throws(() => boxed.snapshot(), TypeError);
  const strClock = createFallbackPolicy({ clock: () => 'now' });
  assert.throws(() => strClock.snapshot(), TypeError);
});

test('invariant: throwing then-getter degrades to a plain synchronous result (M1139-5)', () => {
  const { policy } = makeHarness({ maxL3PerWindow: 0 });
  const booby = { tier: 1, reason: 'ok' };
  Object.defineProperty(booby, 'then', {
    enumerable: true,
    get() { throw new Error('bang-then'); },
  });
  let out;
  assert.doesNotThrow(() => { out = policy.routeUpdate('t', () => booby, () => assert.fail('l3Fn must not run')); });
  assert.equal(out, booby, 'throwing-then attempt result is classified synchronously and returned verbatim');
  assert.equal(policy.getState('t').currentTier, 1);

  trip(policy, 'pinned-inst');
  assert.doesNotThrow(() => {
    const fused = policy.routeUpdate('pinned-inst', () => assert.fail('no attempt'), () => booby);
    assert.equal(fused.action, 'bypass-l3');
  });
});

test('invariant: first-throw thenable assimilates to a rejection recovered via l3Fn, never a synchronous escape (M1139-6)', async () => {
  const { policy } = makeHarness();
  const boom = new Error('then-boom');
  const evilThenable = {
    then() { throw boom; },
  };
  let l3Calls = 0;
  let routed;
  assert.doesNotThrow(() => {
    routed = policy.routeUpdate('e', () => evilThenable, () => {
      l3Calls += 1;
      return { tier: 3 };
    });
  }, 'routeUpdate must not throw synchronously for a hostile thenable');
  assert.equal(typeof routed.then, 'function', 'hostile thenable still yields a promise');
  const resolved = await routed;
  assert.equal(resolved.tier, 3, 'assimilation rejection routes to l3Fn exactly once');
  assert.equal(l3Calls, 1);
});

test('invariant: l3Fn returning a booby object still yields the bypass directive view (M1139-7)', () => {
  const { policy } = makeHarness({ maxL3PerWindow: 0 });
  policy.classifyResult('p', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  assert.equal(policy.isPinned('p'), true);

  const booby = {};
  Object.defineProperty(booby, 'tier', {
    enumerable: true,
    get() { throw new Error('bang-l3-tier'); },
  });
  let out;
  assert.doesNotThrow(() => {
    out = policy.routeUpdate('p', () => assert.fail('attempt must not run'), () => booby);
  });
  assert.equal(out.action, 'bypass-l3');
  assert.equal(out.pinned, true);
  assert.equal(out.pinnedL3, true);
});

test('invariant: hostile attempt errors degrade without a secondary hostile read (M1139-8)', () => {
  const { policy } = makeHarness({ maxL3PerWindow: 0 });

  const hostileMessage = new Error('placeholder');
  Object.defineProperty(hostileMessage, 'message', {
    enumerable: true,
    get() { throw new Error('bang-message'); },
  });
  let out;
  assert.doesNotThrow(() => {
    out = policy.routeUpdate('m', () => { throw hostileMessage; }, (ctx) => {
      assert.equal(typeof ctx.error, 'string');
      return { tier: 3, reasonCode: FALLBACK_REASON_CODES.SELF_HEAL_FULL_FAILED };
    });
  });
  assert.equal(out.tier, 3);

  const hostileError = new Proxy(new Error('x'), {
    get(_target, prop) {
      if (prop === 'message' || prop === 'stack') throw new Error('bang-proxy-error');
      return Reflect.get(_target, prop, _target);
    },
  });
  assert.doesNotThrow(() => {
    const proxyOut = policy.routeUpdate('proxy-err', () => { throw hostileError; }, () => ({ tier: 3 }));
    assert.equal(proxyOut.tier, 3);
  });
});

test('invariant: retry counting respects boolean-only tier when ok:false is absent (M1139-9 lock)', () => {
  const { policy } = makeHarness();
  policy.classifyResult('r', { tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL, degraded: true });
  assert.equal(policy.getState('r').l2FailureCount, 1);
  assert.equal(policy.getState('r').l2RetryCount, 0);
  policy.classifyResult('r', { tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL, degraded: true });
  assert.equal(policy.getState('r').l2RetryCount, 1, 'second consecutive L2 failure counts as one retry');
  policy.classifyResult('r', { tier: 1, reasonCode: 0 });
  policy.classifyResult('r', { tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL, degraded: true });
  assert.equal(policy.getState('r').l2RetryCount, 1, 'L1 success resets the retry latch');
});

test('invariant: reason-code lookups in the error-recovery and L3-accounting paths accept names and strings (M1139-10)', () => {
  const { policy } = makeHarness();

  // Error object carrying a NAMED reasonCode resolves instead of defaulting to OTHER.
  const errOut = policy.routeUpdate('named-err', () => {
    const e = new Error('named failure');
    e.reasonCode = 'BRIDGE_REJECT';
    throw e;
  }, () => ({ tier: 3 }));
  assert.equal(errOut.tier, 3);
  assert.equal(policy.getState('named-err').l3ReasonCounts[FALLBACK_REASON_CODES.BRIDGE_REJECT], 1);

  // l3Fn result carrying a numeric-string reasonCode is accounted under that code.
  policy.routeUpdate('str-code', () => { throw new Error('plain failure'); }, () => ({
    tier: 3,
    reasonCode: '7',
  }));
  assert.equal(policy.getState('str-code').l3ReasonCounts[FALLBACK_REASON_CODES.BRIDGE_REJECT], 1);
});

test('invariant: boolean reasonCode is rejected at the classify boundary and recovered on the route boundary (M1139-11 locks)', async () => {
  const { policy } = makeHarness();

  // classifyResult path: boolean reasonCode throws RangeError (strict boundary).
  assert.throws(() => policy.classifyResult('b', { tier: 3, reasonCode: false }), RangeError);

  // routeUpdate sync attempt return path: the classify RangeError is caught by
  // routeUpdate's try/catch and recovered through l3Fn (OTHER), never escaping.
  let syncL3Calls = 0;
  const syncOut = policy.routeUpdate('b2', () => ({ tier: 3, reasonCode: true }), () => {
    syncL3Calls += 1;
    return { tier: 3 };
  });
  assert.equal(syncL3Calls, 1, 'boolean reasonCode on sync attempt return recovers via l3Fn once');
  assert.equal(syncOut.tier, 3);
  assert.equal(policy.getState('b2').l3ReasonCounts[FALLBACK_REASON_CODES.OTHER], 1);

  // routeUpdate async attempt return path: the RangeError surfaces as a
  // rejected promise so async callers can await/catch it uniformly.
  const asyncRouted = policy.routeUpdate('b4', async () => ({ tier: 3, reasonCode: true }), () => ({ tier: 3 }));
  await assert.rejects(asyncRouted, RangeError);

  // The internal recover path never throws for a boolean reasonCode on the
  // ERROR object -- it downgrades to OTHER and still runs l3Fn.
  const out = policy.routeUpdate('b3', () => {
    const e = new Error('bool code failure');
    e.reasonCode = true;
    throw e;
  }, () => ({ tier: 3 }));
  assert.equal(out.tier, 3);
  assert.equal(policy.getState('b3').l3ReasonCounts[FALLBACK_REASON_CODES.OTHER], 1);
});

test('invariant: metricsSink object-shape validation rejects shapeless and array sinks (M1139-13)', () => {
  assert.throws(() => createFallbackPolicy({ metricsSink: {} }), TypeError);
  assert.throws(() => createFallbackPolicy({ metricsSink: [] }), TypeError);
  assert.throws(() => createFallbackPolicy({ metricsSink: new Date() }), TypeError);
  assert.throws(() => createFallbackPolicy({ metricsSink: new Map() }), TypeError);
  assert.throws(() => createFallbackPolicy({ metricsSink: Object.create(null) }), TypeError);

  class PushOnlySink {
    push() {}
  }
  assert.throws(() => createFallbackPolicy({ metricsSink: new PushOnlySink() }), TypeError);

  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: () => {} }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { record() {} } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { push() {} } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { increment() {} } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { recordFallback() {} } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { snapshot() { return {}; } } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { tierCounts: {} } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: { fallbackCounts: [] } }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: createMetrics() }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: null }));
  assert.doesNotThrow(() => createFallbackPolicy({ metricsSink: undefined }));
  assert.doesNotThrow(() => createFallbackPolicy({}));
});

test('invariant: string/blocked reason alias still resolves through reasonCode field (M1139-12 locks)', () => {
  const { policy } = makeHarness();
  assert.equal(
    policy.classifyResult('s', { tier: 3, reasonCode: 'bridgeReject' }).reasonCode,
    FALLBACK_REASON_CODES.BRIDGE_REJECT,
  );
  assert.equal(
    policy.classifyResult('s', { tier: 3, reasonCode: '7' }).reasonCode,
    FALLBACK_REASON_CODES.BRIDGE_REJECT,
  );
  const blocked = policy.classifyResult('s', { tier: 3, reasonCode: 'CIRCUIT_OPEN', blocked: true });
  assert.equal(blocked.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(blocked.action, 'bypass-l3');
  assert.equal(blocked.pinned, true);
});
