import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFallbackPolicy,
  FallbackPolicy,
  POLICY_STATE,
  DEFAULT_MAX_L3_PER_WINDOW,
  DEFAULT_WINDOW_MS,
  L3_PIN_THRESHOLD,
  L3_WINDOW_MS,
} from '../../src/fallback-policy/policy.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { FALLBACK_DIAGNOSES, summarizeFallbackMetrics, diagnosePolicySnapshot } from '../../src/fallback-policy/diagnose.mjs';
import { createDirtyProbeLayout } from '../../src/fallback-policy/circuit/delta-probe.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'fallback-policy');

function makeClock(start = 0) {
  let now = start;
  return {
    clock: () => now,
    set(value) {
      now = value;
    },
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

function makeHarness(options = {}) {
  const time = makeClock(options.startTime || 0);
  const transitions = [];
  const sinkEvents = [];
  const policy = createFallbackPolicy({
    windowMs: DEFAULT_WINDOW_MS,
    recoveryCooldownMs: 5000,
    ...options,
    clock: time.clock,
    onTransition: (event) => {
      transitions.push(event);
      if (typeof options.onTransition === 'function') options.onTransition(event);
    },
    metricsSink: (event) => {
      sinkEvents.push(event);
      if (typeof options.metricsSink === 'function') options.metricsSink(event);
    },
  });
  return { policy, time, transitions, sinkEvents };
}

function tripDefaultPolicy(harness, instanceId = 'inst-a') {
  const { policy, time } = harness;
  for (let i = 0; i < L3_PIN_THRESHOLD; i += 1) {
    time.advance(10);
    const res = policy.classifyResult(instanceId, {
      tier: 3,
      reason: 'l3-fallback',
      reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED,
    });
    assert.equal(res.pinned, false, `L3 #${i + 1} within window must not pin (strict > threshold)`);
    assert.equal(res.circuitOpened, false);
  }
  time.advance(10);
  const sixth = policy.classifyResult(instanceId, {
    tier: 3,
    reason: 'l3-fallback',
    reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED,
  });
  assert.equal(sixth.pinned, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(sixth.state, POLICY_STATE.OPEN);
  assert.equal(sixth.action, 'bypass-l3');
  return sixth;
}

test('default thresholds match runtime fallback.mjs constants and TierController strict > semantics', () => {
  assert.equal(L3_WINDOW_MS, 1000);
  assert.equal(DEFAULT_WINDOW_MS, L3_WINDOW_MS);
  assert.equal(L3_PIN_THRESHOLD, 5);
  assert.equal(DEFAULT_MAX_L3_PER_WINDOW, L3_PIN_THRESHOLD);

  // Cross-check against real TierController on the exact same event timeline.
  let now = 0;
  const tcMetrics = createMetrics();
  const tc = new TierController({ clock: () => now, metrics: tcMetrics });
  const handle = { slotId: 1 };
  const { policy, time } = makeHarness();
  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    time.set(now);
    const tcRes = tc.recordTier(handle, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    const polRes = policy.classifyResult('inst', { tier: 3, reason: 'l3-fallback', reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
    assert.equal(tcRes.pinnedL3, false);
    assert.equal(polRes.pinned, tcRes.pinnedL3);
    assert.equal(polRes.l3EventsInWindow, tcRes.l3EventsInWindow);
  }
  now = 50;
  time.set(now);
  const tcSixth = tc.recordTier(handle, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  const polSixth = policy.classifyResult('inst', { tier: 3, reason: 'l3-fallback', reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  assert.equal(tcSixth.pinnedL3, true);
  assert.equal(tcSixth.circuitOpened, true);
  assert.equal(polSixth.pinned, true);
  assert.equal(polSixth.circuitOpened, true);
  assert.equal(polSixth.l3EventsInWindow, tcSixth.l3EventsInWindow);
});

test('① sliding window: with default threshold 5, 4 L3 never pin, 5th does not pin (>5), 6th pins; with maxL3PerWindow=4 5th pins (>= threshold count)', () => {
  const { policy, time } = makeHarness();
  for (let i = 0; i < 4; i += 1) {
    time.advance(10);
    const res = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
    assert.equal(res.pinned, false);
    assert.equal(res.l3EventsInWindow, i + 1);
  }
  assert.equal(policy.isPinned('a'), false);

  time.advance(10);
  const fifth = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(fifth.l3EventsInWindow, 5);
  assert.equal(fifth.pinned, false, 'default aligns with TierController: >5 means 6th pins');

  time.advance(10);
  const sixth = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(sixth.l3EventsInWindow, 6);
  assert.equal(sixth.pinned, true);
  assert.equal(policy.getState('a').pinnedL3, true);

  // Inclusive alternative: maxL3PerWindow=4 means 5th L3 reaches threshold and pins.
  const alt = makeHarness({ maxL3PerWindow: 4 });
  for (let i = 0; i < 4; i += 1) {
    alt.time.advance(5);
    const r = alt.policy.classifyResult('b', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
    assert.equal(r.pinned, false);
  }
  alt.time.advance(5);
  const fifthAlt = alt.policy.classifyResult('b', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(fifthAlt.pinned, true);
  assert.equal(fifthAlt.circuitOpened, true);
  assert.equal(fifthAlt.l3EventsInWindow, 5);
});

test('② expired records sliding out of window no longer count, exact window boundary [0, windowMs) matches TierController', () => {
  const { policy, time } = makeHarness({ maxL3PerWindow: 4 });
  // 4 L3 at t = 0, 100, 200, 300.
  for (const t of [0, 100, 200, 300]) {
    time.set(t);
    policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  }
  assert.equal(policy.getState('a').l3EventsInWindow, 4);

  // At t = 1000, t=0 event is exactly 1000ms old -> outside strict <1000 window.
  time.set(1000);
  const atBoundary = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(atBoundary.l3EventsInWindow, 4, 't=0 expired, t=100/200/300 + current = 4');
  assert.equal(atBoundary.pinned, false);

  // Advance so t=100 expires (t >= 1100), keep 200/300/1000 -> add at 1100 makes 4, still not >4.
  time.set(1100);
  const afterPrune = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(afterPrune.l3EventsInWindow, 4, '200, 300, 1000, 1100 remain');
  assert.equal(afterPrune.pinned, false);

  time.set(1101);
  const fifthLive = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(fifthLive.l3EventsInWindow, 5);
  assert.equal(fifthLive.pinned, true, '200,300,1000,1100,1101 = 5 events inside (101ms, 1101ms] window');
});

test('②b stale/circuit-open blocked records never feed the L3 sliding window (aligns with recordBlocked)', () => {
  const { policy, time } = makeHarness();
  tripDefaultPolicy({ policy, time }, 'a');
  assert.equal(policy.getState('a').l3EventsInWindow, 6);

  // Advance window past old timestamps and push 50 bypass results: they are blocked, not new L3 escalations.
  time.advance(1200);
  for (let i = 0; i < 50; i += 1) {
    const out = policy.routeUpdate('a', () => assert.fail('attemptFn must not run while pinned'), () => ({
      tier: 3,
      reason: 'circuit-open',
      reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
      blocked: true,
    }));
    assert.equal(out.action, 'bypass-l3');
    assert.equal(out.pinned, true);
    time.advance(10);
  }
  assert.equal(policy.getState('a').l3EventsInWindow, 0);
  assert.equal(policy.isPinned('a'), true);
});

test('③ pinned instance routes 100% to L3, attemptFn called 0 times, returns bypass-l3 directive and emits metrics', () => {
  const { policy, time, transitions, sinkEvents } = makeHarness();
  tripDefaultPolicy({ policy, time }, 'card-1');

  let attempts = 0;
  let l3Calls = 0;
  const expectedL3 = { tier: 3, reason: 'circuit-open', reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN, changed: false };
  for (let i = 0; i < 100; i += 1) {
    time.advance(20); // 2000ms total < 5000ms cooldown
    const out = policy.routeUpdate('card-1', () => {
      attempts += 1;
      return { tier: 1, reason: 'ok' };
    }, () => {
      l3Calls += 1;
      return expectedL3;
    });
    assert.equal(out.action, 'bypass-l3');
    assert.equal(out.pinned, true);
    assert.equal(out.pinnedL3, true);
    assert.equal(out.tier, 3);
    assert.deepEqual(out, expectedL3);
  }
  assert.equal(attempts, 0);
  assert.equal(l3Calls, 100);

  const directive = policy.beforeUpdate('card-1');
  assert.equal(directive.action, 'bypass-l3');
  assert.equal(directive.pinned, true);
  assert.equal(typeof directive.reason, 'string');

  const st = policy.getState('card-1');
  assert.equal(st.bypassedCount, 100);
  assert.equal(st.pinned, true);
  assert.equal(policy.snapshot().pinnedCount, 1);
  assert.equal(transitions.filter((e) => e.type === 'circuit-open').length, 1);
  assert.ok(sinkEvents.some((e) => e.kind === 'bypass-l3'));

  // Frozen l3Fn return values are also handled safely without throwing.
  const frozenOut = policy.routeUpdate('card-1', () => assert.fail('pinned'), () => Object.freeze({ tier: 3, reason: 'circuit-open' }));
  assert.equal(frozenOut.action, 'bypass-l3');
  assert.equal(frozenOut.pinned, true);
});

test('④a cooldown expiry enters half-open; first probe failure immediately re-pins and doubles backoff capped by maxBackoffMs', () => {
  const { policy, time, transitions } = makeHarness({
    pinDurationMs: 1000,
    recoveryCooldownMs: 1000,
    maxBackoffMs: 3500,
  });
  tripDefaultPolicy({ policy, time }, 'a');
  const firstOpenAt = time.clock();

  // Just before cooldown expires: still pinned.
  time.set(firstOpenAt + 999);
  assert.equal(policy.beforeUpdate('a').action, 'bypass-l3');

  // Exactly at cooldown expiry: enters half-open and allows 1 trial.
  time.set(firstOpenAt + 1000);
  let attempts = 0;
  let l3Calls = 0;
  const failed = policy.routeUpdate('a', () => {
    attempts += 1;
    return { tier: 3, reason: 'box tolerance exceeded again', reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED };
  }, () => {
    l3Calls += 1;
    return { tier: 3, reason: 'l3-after-reopen', reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED };
  });
  assert.equal(attempts, 1);
  assert.equal(l3Calls, 0, 'attemptFn already performed L3 internally; policy must not call l3Fn again');
  assert.equal(failed.tier, 3);

  let st = policy.getState('a');
  assert.equal(st.state, POLICY_STATE.OPEN);
  assert.equal(st.pinned, true);
  assert.equal(st.cooldownMs, 2000, 'backoff doubles after first half-open failure');
  assert.equal(st.nextProbeAt, firstOpenAt + 1000 + 2000);
  assert.equal(st.reopenCount, 1);

  // Second backoff expires at +2000 -> probe fails again -> cooldown becomes min(2000*2, 3500) = 3500.
  time.set(st.nextProbeAt);
  policy.routeUpdate('a', () => ({ tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL }), () => ({ tier: 3 }));
  st = policy.getState('a');
  assert.equal(st.pinned, true, 'L2 admission failure during half-open counts as probe failure');
  assert.equal(st.cooldownMs, 3500, 'backoff capped by maxBackoffMs');
  assert.equal(st.reopenCount, 2);

  // L3 escalation inside half-open also counts as failure and increments halfOpenFailures.
  time.set(st.nextProbeAt);
  policy.routeUpdate('a', () => ({ tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL }), () => ({ tier: 3 }));
  st = policy.getState('a');
  assert.equal(st.cooldownMs, 3500, 'stays capped at maxBackoffMs');
  assert.equal(policy.snapshot().halfOpen.failures, 3);
  assert.ok(transitions.some((e) => e.type === 'circuit-reopen'));
});

test('④b half-open recovery: 1st probe success followed by 3 consecutive successes fully unpins to L1', () => {
  const { policy, time, transitions } = makeHarness({
    recoveryCooldownMs: 1000,
    recoverySuccessThreshold: 3,
  });
  tripDefaultPolicy({ policy, time }, 'a');
  const openAt = policy.getState('a').pinnedAt;
  time.set(openAt + 1000);

  let attempts = 0;
  const outcomes = [];
  for (let i = 0; i < 3; i += 1) {
    const out = policy.routeUpdate('a', () => {
      attempts += 1;
      return { tier: 1, reason: 'ok', reasonCode: 0, changed: true };
    }, () => {
      assert.fail('l3Fn must not be called during successful half-open probes');
    });
    outcomes.push(out);
    assert.equal(policy.getState('a').state, i < 2 ? POLICY_STATE.HALF_OPEN : POLICY_STATE.CLOSED, `after success #${i + 1} phase`);
    assert.equal(policy.isPinned('a'), false, 'half-open probes are allowed to run L1/L2, not pinned-bypass');
  }
  assert.equal(attempts, 3);
  const st = policy.getState('a');
  assert.equal(st.state, POLICY_STATE.CLOSED);
  assert.equal(st.pinned, false);
  assert.equal(st.pinnedL3, false);
  assert.equal(st.cooldownMs, 1000, 'cooldown resets to base after full recovery');
  assert.equal(st.l3EventsInWindow, 0, 'window cleared on full recovery so future L3 counts start clean');
  assert.equal(st.recoveryCount, 1);
  assert.equal(policy.snapshot().halfOpen.successes, 3);
  assert.equal(policy.snapshot().halfOpen.trials, 3);
  assert.equal(policy.snapshot().halfOpen.successRate, 1);
  assert.equal(policy.snapshot().circuitClosed, 1);
  assert.ok(transitions.some((e) => e.type === 'circuit-close' || e.action === 'unpin-l3'));

  // Fully unpinned: next normal update runs attemptFn (L1) freely.
  const normal = policy.routeUpdate('a', () => ({ tier: 1, reason: 'ok', reasonCode: 0 }), () => ({ tier: 3 }));
  assert.equal(normal.tier, 1);

  // Also verify tier:2 success (changed:true, no error reasonCode) does not fail probe, and throw during half-open re-pins.
  const h2 = makeHarness({ recoveryCooldownMs: 500 });
  tripDefaultPolicy(h2, 'x');
  h2.time.advance(500);
  const r1 = h2.policy.routeUpdate('x', () => ({ tier: 2, changed: true, reason: 'l2-updated', reasonCode: 0 }), () => ({ tier: 3 }));
  assert.equal(r1.tier, 2);
  assert.equal(h2.policy.getState('x').consecutiveSuccesses, 1);

  h2.time.advance(1);
  h2.policy.routeUpdate('x', () => { throw new Error('boom'); }, () => ({ tier: 3, reasonCode: FALLBACK_REASON_CODES.SELF_HEAL_FULL_FAILED }));
  assert.equal(h2.policy.getState('x').state, POLICY_STATE.OPEN);
  assert.equal(h2.policy.getState('x').cooldownMs, 1000);
});

test('④c half-open admits a single in-flight probe to concurrent callers until classified', () => {
  const { policy, time } = makeHarness({ recoveryCooldownMs: 1000 });
  tripDefaultPolicy({ policy, time }, 'a');
  time.advance(1000);
  assert.equal(policy.beforeUpdate('a').action, 'allow');
  // Second concurrent caller while first probe has not yet returned must bypass to L3.
  const second = policy.beforeUpdate('a');
  assert.equal(second.action, 'bypass-l3');
  assert.equal(second.reason, 'probe-in-flight');
  // After classifying the first probe success, next caller can probe again.
  policy.classifyResult('a', { tier: 1, reason: 'ok' });
  assert.equal(policy.beforeUpdate('a').action, 'allow');
  policy.classifyResult('a', { tier: 1, reason: 'ok' });
});

test('⑤ instances are isolated: instance A pinned does not affect instance B on L1 or its own thresholds', () => {
  const { policy, time } = makeHarness();
  tripDefaultPolicy({ policy, time }, 'A');

  let bAttempts = 0;
  for (let i = 0; i < 20; i += 1) {
    time.advance(5);
    const outB = policy.routeUpdate('B', () => {
      bAttempts += 1;
      return { tier: 1, reason: 'ok', reasonCode: 0, changed: true };
    }, () => assert.fail('B must never reach l3Fn'));
    assert.equal(outB.tier, 1);
  }
  assert.equal(bAttempts, 20);
  assert.equal(policy.isPinned('B'), false);
  assert.equal(policy.isPinned('A'), true);

  // A remains pinned while B runs.
  assert.equal(policy.routeUpdate('A', () => assert.fail('A is pinned'), () => ({ tier: 3, reasonCode: 10 })).action, 'bypass-l3');
  assert.equal(policy.snapshot().pinnedCount, 1);
  assert.deepEqual(policy.snapshot().pinnedInstances, ['A']);

  // Partial L3 history of B below threshold does not pin B.
  for (let i = 0; i < 5; i += 1) {
    time.advance(10);
    policy.classifyResult('B', { tier: 3, reasonCode: FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE });
  }
  assert.equal(policy.isPinned('B'), false);
  assert.equal(policy.isPinned('A'), true);
});

test('⑥ routeUpdate does not double-fallback when attemptFn already returns tier:2 or tier:3, and handles exceptions safely', () => {
  const { policy, time } = makeHarness();

  let l3Calls = 0;
  const l3Fn = () => {
    l3Calls += 1;
    return { tier: 3, reason: 'from-l3Fn' };
  };

  // attemptFn returns tier:2 (already degraded to L2) -> no extra l3Fn.
  const r2 = policy.routeUpdate('x', () => ({
    tier: 2,
    reason: 'width-changed',
    reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL,
    changed: false,
  }), l3Fn);
  assert.equal(r2.tier, 2);
  assert.equal(l3Calls, 0);
  assert.equal(policy.getState('x').l2FailureCount, 1);
  assert.equal(policy.getState('x').reasonCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);

  // L2 failure / retry tracking across repeated L2 results, reset on L1 success.
  policy.routeUpdate('x', () => ({ tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL }), l3Fn);
  assert.equal(policy.getState('x').l2FailureCount, 2);
  assert.equal(policy.getState('x').l2RetryCount, 1);
  policy.routeUpdate('x', () => ({ tier: 1, reasonCode: 0 }), l3Fn);
  assert.equal(policy.getState('x').l2FailureCount, 2);
  policy.routeUpdate('x', () => ({ tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL }), l3Fn);
  assert.equal(policy.getState('x').l2RetryCount, 1, 'after L1 success a fresh L2 failure is not a retry');

  // attemptFn returns tier:3 (already called fallbackToL3 itself) -> no extra l3Fn.
  for (let i = 0; i < 5; i += 1) {
    time.advance(10);
    const r3 = policy.routeUpdate('x', () => ({
      tier: 3,
      reason: 'l3-fallback',
      reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED,
    }), l3Fn);
    assert.equal(r3.tier, 3);
  }
  assert.equal(l3Calls, 0);
  assert.equal(policy.isPinned('x'), false);
  time.advance(10);
  const sixth = policy.routeUpdate('x', () => ({ tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED }), l3Fn);
  assert.equal(sixth.tier, 3);
  assert.equal(l3Calls, 0, '6th L3 inside attemptFn pins policy but does not re-run l3Fn');
  assert.equal(policy.isPinned('x'), true);
  assert.equal(policy.getState('x').l3ReasonCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 6);
  assert.equal(policy.getState('x').l3FallbackTotal, undefined);

  // When attemptFn throws (and did not execute L3), policy routes to l3Fn once and accounts that L3.
  const h2 = makeHarness();
  let fallbackRuns = 0;
  const errOut = h2.policy.routeUpdate('y', () => {
    throw new Error('L2 kernel panic');
  }, () => {
    fallbackRuns += 1;
    return { tier: 3, reason: 'self-heal-failed' };
  });
  assert.equal(errOut.tier, 3);
  assert.equal(fallbackRuns, 1);
  assert.equal(h2.policy.getState('y').l3ReasonCounts[FALLBACK_REASON_CODES.OTHER], 1);

  // If thrown error explicitly marks L3 as already executed, do not call l3Fn again.
  const errAlready = h2.policy.routeUpdate('z', () => {
    const e = new Error('already fell back');
    e.l3Executed = true;
    throw e;
  }, () => assert.fail('l3Fn must not run when error says L3 already executed'));
  assert.equal(errAlready.tier, 3);

  // Async attemptFn returning promise is supported and never double-calls l3Fn.
  return (async () => {
    let asyncL3 = 0;
    const asyncRes = await policy.routeUpdate('async-ok', async () => ({ tier: 1, reason: 'ok' }), async () => {
      asyncL3 += 1;
      return { tier: 3 };
    });
    assert.equal(asyncRes.tier, 1);
    assert.equal(asyncL3, 0);

    const asyncThrow = await policy.routeUpdate('async-fail', async () => {
      throw new Error('async failure');
    }, async () => ({ tier: 3, reason: 'async-l3' }));
    assert.equal(asyncThrow.tier, 3);
    assert.equal(policy.getState('async-fail').state, POLICY_STATE.CLOSED);
    assert.equal(policy.getState('async-fail').l3ReasonCounts[FALLBACK_REASON_CODES.OTHER], 1);
  })();
});

test('⑦ L2 failure/retry counters track window and totals, and metricsSink createMetrics() stays compatible without double-counting', () => {
  const realMetrics = createMetrics();
  const { policy } = makeHarness({ metricsSink: realMetrics });
  policy.classifyResult('m', { tier: 1, reason: 'ok', reasonCode: 0 });
  policy.classifyResult('m', { tier: 2, reason: 'width-changed', reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL });
  policy.classifyResult('m', { tier: 2, reason: 'width-changed', reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL });
  policy.classifyResult('m', { tier: 3, reason: 'l3-fallback', reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });

  assert.equal(policy.getState('m').l2FailureCount, 2);
  assert.equal(policy.getState('m').l2RetryCount, 1);
  assert.equal(policy.getState('m').l2FailuresInWindow, 2);
  assert.equal(policy.getState('m').l2RetriesInWindow, 1);
  assert.equal(policy.getState('m').windowReasonCounts.L1_ADMISSION_FAIL, 2);
  assert.equal(policy.getState('m').windowReasonCounts.BRIDGE_REJECT, 1);

  // Policy has its own snapshot and does not mutate caller's tierCounts.
  assert.equal(realMetrics.tierCounts.l1, 0);
  assert.equal(policy.snapshot().tierCounts.l1, 1);
  assert.equal(policy.snapshot().tierCounts.l2, 2);
  assert.equal(policy.snapshot().tierCounts.l3, 1);
});

test('classifyResult integrates with real runtime updateTextSlot/updateProgressSlot and fallbackToL3 signatures', () => {
  const registryDesc = {
    templateId: 'hud.card',
    componentShapeKey: 'shape:hud-card',
    skeletonElementCount: 2,
    fields: [
      { name: 'looseWidth', type: 'f32', default: 12, byteOffset: 0 },
      { name: 'progress', type: 'f32', default: 0, byteOffset: 4 },
      { name: 'content', type: 'u32', default: 0, byteOffset: 8 },
    ],
    slots: [
      { name: 'looseLabel', type: 'text', fieldName: 'looseWidth', intrinsicWidthIsolation: false },
      { name: 'bar', type: 'progress', fieldName: 'progress' },
    ],
  };
  const runtime = createRuntime({ templates: [registryDesc], advanceProvider: () => 12 });
  const handle = runtime.mountInstance('hud.card', { looseWidth: 12 });
  const { policy } = makeHarness();

  const textRes = policy.classifyResult(handle, runtime.updateTextSlot(handle, 'looseLabel', 'hello'));
  assert.equal(textRes.tier, 2);
  assert.equal(textRes.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(policy.getState(handle).reasonCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);

  const progRes = policy.classifyResult(handle, runtime.updateProgressSlot(handle, 'bar', 0.5));
  assert.equal(progRes.tier, 1);
  assert.equal(progRes.changed, true);

  const l3Res = policy.classifyResult(handle, runtime.fallbackToL3(handle, FALLBACK_REASON_CODES.BRIDGE_REJECT));
  assert.equal(l3Res.tier, 3);
  assert.equal(l3Res.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);

  // When runtime's own TierController pins a handle, its update* returns tier:3 circuit-open;
  // policy classifies circuit-open results as blocked bypass rather than counting them as new L3 escalations.
  for (let i = 0; i < 5; i += 1) {
    policy.classifyResult(handle, runtime.fallbackToL3(handle, FALLBACK_REASON_CODES.BRIDGE_REJECT));
  }
  // Fresh handle: policy not yet pinned, but runtime's own TierController pins it; CIRCUIT_OPEN result syncs policy to OPEN.
  const handle2 = runtime.mountInstance('hud.card', { looseWidth: 12 });
  for (let i = 0; i < 6; i += 1) runtime.fallbackToL3(handle2, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  const blocked = policy.classifyResult(handle2, runtime.updateProgressSlot(handle2, 'bar', 0.7));
  assert.equal(blocked.tier, 3);
  assert.equal(blocked.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(blocked.action, 'bypass-l3');
  assert.equal(blocked.pinned, true);
  assert.equal(policy.isPinned(handle2), true);
});

test('resetInstance/unpinInstance/detach clear circuit state, support handle objects and numeric/string ids', () => {
  const { policy, time } = makeHarness();
  const handle = { slotId: 42 };
  tripDefaultPolicy({ policy, time }, handle);
  assert.equal(policy.isPinned(handle), true);
  assert.equal(policy.unpinInstance(handle), true);
  assert.equal(policy.isPinned(handle), false);

  tripDefaultPolicy({ policy, time }, 7);
  assert.equal(policy.isPinned(7), true);
  assert.equal(policy.detach(7), true);
  assert.equal(policy.getState(7), null);
  assert.equal(policy.snapshot().pinnedCount, 0);

  tripDefaultPolicy({ policy, time }, 's');
  policy.reset();
  assert.equal(policy.getState('s'), null);
  assert.equal(policy.snapshot().tierCounts.l3, 0);
});

test('class FallbackPolicy is exported and validates invalid constructor arguments', () => {
  assert.throws(() => new FallbackPolicy({ clock: 1 }), TypeError);
  assert.throws(() => new FallbackPolicy({ windowMs: 0 }), RangeError);
  assert.throws(() => new FallbackPolicy({ maxL3PerWindow: -1 }), RangeError);
  assert.throws(() => new FallbackPolicy({ pinDurationMs: 0 }), RangeError);
  assert.throws(() => new FallbackPolicy({ maxBackoffMs: 10, pinDurationMs: 100 }), RangeError);
  assert.throws(() => new FallbackPolicy({ recoverySuccessThreshold: 0 }), RangeError);
  const p = new FallbackPolicy();
  assert.equal(p instanceof FallbackPolicy, true);
  assert.throws(() => p.classifyResult('a', null), TypeError);
  assert.throws(() => p.classifyResult('a', { tier: 3, reasonCode: 99 }), RangeError);
});

test('src/fallback-policy sources are browser-safe pure JS ESM: no node:*, require, eval, new Function or CRLF', () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs'));
  assert.deepEqual(files.sort(), ['diagnose.mjs', 'index.mjs', 'policy.mjs']);
  const forbidden = [
    { label: 'node: builtin import', regex: /(?:from|import)\s*['"]node:/ },
    { label: 'CommonJS require', regex: /\brequire\s*\(/ },
    { label: 'eval call', regex: /(?:^|[^\w$])eval\s*\(/m },
    { label: 'Function constructor', regex: /new\s+Function\b/ },
    { label: 'TextEncoder reference', regex: /TextEncoder/ },
    { label: 'TextDecoder reference', regex: /TextDecoder/ },
  ];
  for (const name of files) {
    const raw = readFileSync(path.join(SRC_DIR, name), 'utf8');
    const source = raw.replace(/\r\n?/g, '\n');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings on disk`);
    for (const rule of forbidden) {
      assert.equal(rule.regex.test(source), false, `${name} must not contain ${rule.label}`);
    }
    const specs = [...source.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${name} imports relative path '${spec}'`);
      assert.equal(spec.startsWith('node:'), false);
    }
  }
});

test('diagnose covers all 12 FALLBACK_REASON_CODES and summarizeFallbackMetrics percentages sum consistently', () => {
  assert.equal(FALLBACK_DIAGNOSES.length, 12);
  const seenCodes = new Set();
  for (const item of FALLBACK_DIAGNOSES) {
    assert.equal(typeof item.code, 'number');
    assert.ok(item.code >= 0 && item.code < 12);
    assert.ok(!seenCodes.has(item.code));
    seenCodes.add(item.code);
    assert.ok(['L1', 'L2', 'L3'].includes(item.level), `code ${item.code} level is L1/L2/L3`);
    assert.ok(typeof item.title === 'string' && item.title.length > 0);
    assert.ok(typeof item.description === 'string' && item.description.length > 0);
    assert.ok(typeof item.suggestion === 'string' && item.suggestion.length > 0);
    assert.match(item.suggestion, /[一-鿿]/, `code ${item.code} suggestion is Chinese`);
    if (item.isFallback) assert.notEqual(item.level, 'L1');
  }
  for (let code = 0; code < 12; code += 1) {
    assert.equal(seenCodes.has(code), true);
  }
  assert.equal(FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL].level, 'L2');
  assert.match(FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL].suggestion, /intrinsicWidthIsolation/);
  assert.match(FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS].suggestion, /advance/);
  assert.match(FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.BRIDGE_REJECT].suggestion + FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE].suggestion, /闭包引用选择器|离线|SVG/);
  assert.match(FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE].suggestion + FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.CONTEXT_FINGERPRINT_MISS].suggestion, /闭包引用选择器/);

  const metricsObj = {
    tierCounts: { l1: 70, l2: 20, l3: 10 },
    fallbackCounts: new Array(12).fill(0).map((_, code) => (code === 0 ? 70 : code * 2)),
  };
  const { policy, time } = makeHarness({ pinDurationMs: 5000 });
  tripDefaultPolicy({ policy, time }, 'p3');
  time.advance(5000);
  policy.beforeUpdate('p3'); // triggers half-open entry for p3
  tripDefaultPolicy({ policy, time }, 'p1');
  tripDefaultPolicy({ policy, time }, 'p2');

  const snap = policy.snapshot();
  const summary = summarizeFallbackMetrics(metricsObj, snap);

  assert.equal(summary.l1HitRate, 70 / (70 + 20 + 10));
  assert.ok(Math.abs(summary.l1HitRate + summary.l2HitRate + summary.l3HitRate - 1) < 1e-12);
  assert.equal(summary.pinnedCount, 2);
  assert.equal(summary.halfOpenCount, 1);
  assert.equal(summary.circuits.length, 3);
  assert.equal(summary.byReason.length, 12);
  assert.equal(summary.fallbackCounts.length, 12);

  let countSum = 0;
  let shareSum = 0;
  for (let i = 0; i < 12; i += 1) {
    assert.equal(summary.fallbackCounts[i], metricsObj.fallbackCounts[i]);
    assert.equal(summary.byReason[i].count, metricsObj.fallbackCounts[i]);
    countSum += summary.byReason[i].count;
    shareSum += summary.reasonShare[i];
  }
  assert.equal(countSum, summary.totalFallbackReasons);
  assert.ok(Math.abs(shareSum - 1) < 1e-12, `reason shares sum to 1, got ${shareSum}`);

  // Non-OK shares also sum to 1 when non-OK > 0.
  const nonOkSum = summary.nonOkReasonShare.slice(1).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(nonOkSum - 1) < 1e-12);

  // halfOpen success rate from real snapshot: 0 trials so far -> 0, after 2 successes -> 2/2 = 1.
  assert.equal(summary.halfOpenSuccessRate, 0);
  policy.classifyResult('p3', { tier: 1, reason: 'ok' });
  policy.classifyResult('p3', { tier: 1, reason: 'ok' });
  const summary2 = summarizeFallbackMetrics(metricsObj, policy.snapshot());
  assert.equal(summary2.halfOpenSuccessRate, 1);

  // Keyed input compatibility: accepts snapshot() from createMetrics() and plain objects with string keys.
  const realSnap = createMetrics();
  realSnap.recordFallback(FALLBACK_REASON_CODES.BRIDGE_REJECT, 3);
  realSnap.tierCounts.l1 = 5;
  realSnap.tierCounts.l2 = 3;
  realSnap.tierCounts.l3 = 2;
  const s3 = summarizeFallbackMetrics(realSnap.snapshot(), policy.snapshot());
  assert.equal(s3.fallbackCounts[FALLBACK_REASON_CODES.BRIDGE_REJECT], 3);
  assert.equal(s3.l1HitRate, 0.5);
  assert.equal(s3.pinnedCount, Number(policy.isPinned('p1')) + Number(policy.isPinned('p2')));

  const sKeyed = summarizeFallbackMetrics({ fallbackReasons: { BRIDGE_REJECT: 4, L1_ADMISSION_FAIL: 2 }, tiers: { L1: 6, L2: 2, L3: 2 } });
  assert.equal(sKeyed.byKey.BRIDGE_REJECT.count, 4);
  assert.equal(sKeyed.l1HitRate, 0.6);
  assert.equal(sKeyed.pinnedCount, 0);

  // Empty input is well-defined and never NaN.
  const empty = summarizeFallbackMetrics({}, null);
  assert.equal(empty.l1HitRate, 0);
  assert.ok(Number.isFinite(empty.l1HitRate));
  assert.equal(empty.halfOpenSuccessRate, 0);
  assert.equal(empty.pinnedCount, 0);
  assert.equal(empty.reasonShare.reduce((a, b) => a + b, 0), 0);
});

test('P1-1 regression: CIRCUIT_OPEN (reasonCode 10) results never throw ReferenceError across all 3 paths', () => {
  const registryDesc = {
    templateId: 'hud.p1',
    componentShapeKey: 'shape:hud-p1',
    skeletonElementCount: 1,
    fields: [{ name: 'progress', type: 'f32', default: 0, byteOffset: 0 }],
    slots: [{ name: 'bar', type: 'progress', fieldName: 'progress' }],
  };
  const rt = createRuntime({ templates: [registryDesc] });
  const h = rt.mountInstance('hud.p1');
  const { policy: pol, time } = makeHarness();

  // Path 1: real fallbackToL3(h, 10) on an unpinned handle returns { tier:3, reasonCode:10, pinnedL3:false }.
  const raw = rt.fallbackToL3(h, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(raw.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(raw.pinnedL3, false);
  const c1 = pol.classifyResult(h, raw);
  assert.equal(c1.tier, 3);
  assert.equal(c1.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);

  // Path 2: attemptFn returning { tier:3, reasonCode:10 } without blocked/pinnedL3 must not throw and must not call l3Fn.
  let l3Calls2 = 0;
  const r2 = pol.routeUpdate('x', () => ({ tier: 3, reason: 'circuit-open', reasonCode: 10 }), () => {
    l3Calls2 += 1;
    return { tier: 3, reasonCode: 10 };
  });
  assert.equal(r2.tier, 3);
  assert.equal(r2.reasonCode, 10);
  assert.equal(l3Calls2, 0);

  // Path 3: attemptFn throws Error with err.reasonCode = 10 -> caught, l3Fn runs once, no ReferenceError escapes.
  let l3Calls3 = 0;
  const r3 = pol.routeUpdate('y', () => {
    const err = new Error('upstream circuit open');
    err.reasonCode = FALLBACK_REASON_CODES.CIRCUIT_OPEN;
    throw err;
  }, () => {
    l3Calls3 += 1;
    return { tier: 3, reason: 'l3-from-fallback', reasonCode: 10 };
  });
  assert.equal(l3Calls3, 1);
  assert.equal(r3.tier, 3);
  assert.equal(pol.getState('y').l3ReasonCounts[FALLBACK_REASON_CODES.CIRCUIT_OPEN], 1);

  // Also when phase is OPEN and result comes from non-bypass classifyResult, isBlockedBypass logic uses state.phase cleanly.
  tripDefaultPolicy({ policy: pol, time }, 'open-inst');
  assert.doesNotThrow(() => pol.classifyResult('open-inst', { tier: 3, reasonCode: 10 }));
});

test('P1-2a regression: half-open in-flight probe is not disturbed by concurrent bypass L3 failures or circuit-open results', async () => {
  const { policy, time } = makeHarness({ recoveryCooldownMs: 1000, recoverySuccessThreshold: 3 });
  tripDefaultPolicy({ policy, time }, 'a');
  time.advance(1000); // reaches half-open

  let resolveProbe1;
  const probe1Promise = new Promise((resolve) => {
    resolveProbe1 = resolve;
  });
  let attemptCalls = 0;
  const p1 = policy.routeUpdate('a', () => {
    attemptCalls += 1;
    return probe1Promise;
  }, () => {
    assert.fail('probe #1 must use attemptFn, not l3Fn');
  });
  assert.equal(attemptCalls, 1);
  assert.equal(policy.getState('a').state, POLICY_STATE.HALF_OPEN);

  // Call #2 while probe #1 pending: must bypass to l3Fn returning L3 failure { tier:3, reasonCode:5 }.
  const b2 = policy.routeUpdate('a', () => {
    assert.fail('concurrent call #2 attemptFn must not run while probe #1 is in flight');
  }, () => ({ tier: 3, reason: 'box tolerance exceeded', reasonCode: 5, changed: false }));
  assert.equal(b2.action, 'bypass-l3');

  // Call #2b returns blocked CIRCUIT_OPEN result from runtime's own pinned handle.
  const b2b = policy.routeUpdate('a', () => assert.fail('no attemptFn'), () => ({
    tier: 3,
    reason: 'circuit-open',
    reasonCode: 10,
    blocked: true,
  }));
  assert.equal(b2b.action, 'bypass-l3');

  // Assert cooldown unchanged (not doubled), phase still half-open, probe still in flight.
  let st = policy.getState('a');
  assert.equal(st.cooldownMs, 1000);
  assert.equal(st.reopenCount, 0);
  assert.equal(st.state, POLICY_STATE.HALF_OPEN);
  assert.equal(st.consecutiveSuccesses, 0);

  // Call #3 must still not start a second concurrent attemptFn.
  const b3 = policy.routeUpdate('a', () => {
    attemptCalls += 1;
    return { tier: 1 };
  }, () => ({ tier: 3, reasonCode: 5 }));
  assert.equal(attemptCalls, 1, 'no second concurrent probe started');
  assert.equal(b3.action, 'bypass-l3');
  assert.equal(policy.getState('a').state, POLICY_STATE.HALF_OPEN);

  // Now resolve real probe #1 successfully -> counts as 1st success, remains half-open until 3 consecutive successes.
  resolveProbe1({ tier: 1, reason: 'ok', reasonCode: 0, changed: true });
  await p1;
  assert.equal(policy.getState('a').state, POLICY_STATE.HALF_OPEN);
  assert.equal(policy.getState('a').consecutiveSuccesses, 1);
  assert.equal(policy.snapshot().halfOpen.failures, 0);
  assert.equal(policy.getState('a').cooldownMs, 1000);

  // Next two admitted probes succeed -> full recovery to CLOSED.
  for (let i = 0; i < 2; i += 1) {
    policy.routeUpdate('a', () => ({ tier: 1, reason: 'ok', reasonCode: 0 }), () => assert.fail('l3Fn'));
  }
  st = policy.getState('a');
  assert.equal(st.state, POLICY_STATE.CLOSED);
  assert.equal(st.pinned, false);
  assert.equal(policy.isPinned('a'), false);
});

test('P1-2b regression: bypass l3Fn returning { ok:true, tier:1 } does not consume half-open successes or clear probeInFlight; stale probe token ignored', async () => {
  const { policy, time } = makeHarness({ recoveryCooldownMs: 1000, recoverySuccessThreshold: 2 });
  tripDefaultPolicy({ policy, time }, 'b');
  time.advance(1000);

  let resolveProbe1;
  let resolveProbe2;
  let attempts = 0;
  const p1 = policy.routeUpdate('b', () => {
    attempts += 1;
    return new Promise((r) => { resolveProbe1 = r; });
  }, () => ({ tier: 3 }));

  // Concurrent bypass l3Fn returns a success-looking result.
  const bypassOk = policy.routeUpdate('b', () => assert.fail('attemptFn blocked'), () => ({ ok: true, tier: 1, reason: 'ok' }));
  assert.equal(bypassOk.action, 'bypass-l3');
  assert.equal(policy.getState('b').consecutiveSuccesses, 0, 'bypass L1-shaped result does not count as probe success');
  assert.equal(policy.snapshot().halfOpen.trials, 0);

  // Third caller still cannot start probe #2 because probe #1 is still pending.
  policy.routeUpdate('b', () => { attempts += 1; return { tier: 1 }; }, () => ({ tier: 3 }));
  assert.equal(attempts, 1);

  // Force a reopen/cancel scenario via manual reset while probe #1 still pending, then re-trip to test stale token protection.
  // First let probe #1 succeed (success #1 of 2), then start probe #2 and manually reset -> new epoch invalidates token.
  resolveProbe1({ tier: 1, reason: 'ok' });
  await p1;
  assert.equal(policy.getState('b').consecutiveSuccesses, 1);

  const p2 = policy.routeUpdate('b', () => new Promise((r) => { resolveProbe2 = r; }), () => ({ tier: 3 }));
  assert.equal(policy.getState('b').state, POLICY_STATE.HALF_OPEN);
  // Reset closes circuit and invalidates active probe token; subsequent update must not be treated as probe #2 outcome.
  policy.resetInstance('b');
  assert.equal(policy.getState('b').state, POLICY_STATE.CLOSED);
  resolveProbe2({ tier: 3, reasonCode: 5 });
  await p2;
  assert.equal(policy.getState('b').state, POLICY_STATE.CLOSED, 'late result from invalidated probe does not trip closed circuit');
});

test('M133 adversarial: collectFromRegionRangesMap unions every region instead of keeping only the first', () => {
  const layout = createDirtyProbeLayout({
    slots: [
      { slotId: 'f0', spans: [[0, 4, 'f32']] },
      { slotId: 'u0', spans: [[100, 104, 'u32']] },
    ],
    regions: { f32: { base: 0 }, u32: { base: 100 } },
  });
  assert.deepEqual([...layout.collectFromRegionRangesMap({ f32: [[0, 4]], u32: [[0, 4]], i32: [[0, 4]] })].sort(), ['f0', 'u0']);
  // An empty first region must not wipe slots collected from later regions.
  assert.deepEqual([...layout.collectFromRegionRangesMap({ i32: [[0, 4]], u32: [[0, 4]] })], ['u0']);
  // An empty map returns no slots, never the previous call's stale buffer.
  assert.deepEqual([...layout.collectFromRegionRangesMap({})], []);
});

test('M133 adversarial: fractional slot indices throw instead of silently emitting undefined slot ids', () => {
  const layout = createDirtyProbeLayout({ slots: [{ slotId: 'a', spans: [[0, 4]] }, { slotId: 'b', spans: [[4, 8]] }] });
  assert.throws(() => layout.collectFromSlotIndices([1.5]), RangeError);
  assert.throws(() => layout.collectFromSlotIndices(new Set([0.5])), RangeError);
  assert.throws(() => layout.collectFromSlotIndices([NaN]), RangeError);
  assert.deepEqual([...layout.collectFromSlotIndices([1, 0, 1])], ['b', 'a']);
});

test('M133 adversarial: clock rollback must not permanently drop future window events', () => {
  const { policy, time } = makeHarness({ maxL3PerWindow: 10 });
  time.set(500);
  policy.classifyResult('x', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  assert.equal(policy.getState('x').l3EventsInWindow, 1);

  // Roll the clock back: the future event is outside the current window, but
  // it must be retained by the prune so it counts again once time moves forward.
  // The cumulative reasonCounts prove retention without relying on window reads.
  time.set(100);
  assert.equal(policy.getState('x').reasonCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 1);
  assert.equal(policy.getState('x').windowReasonCounts.BOX_TOLERANCE_EXCEEDED, 0);
  assert.equal(policy.getState('x').l3EventsInWindow, 0, 'future event is retained but outside the rolled-back window');

  // Rolling forward again makes the retained event count once more.
  time.set(600);
  assert.equal(policy.getState('x').l3EventsInWindow, 1);
  assert.equal(policy.getState('x').windowReasonCounts.BOX_TOLERANCE_EXCEEDED, 1);
});

test('M133 adversarial: late async probe settling after reset() must not resurrect the forgotten instance', async () => {
  const { policy, time } = makeHarness({ recoveryCooldownMs: 1000, recoverySuccessThreshold: 2 });
  tripDefaultPolicy({ policy, time }, 'a');
  time.advance(1000);

  let resolveProbe;
  const routed = policy.routeUpdate('a', () => new Promise((r) => { resolveProbe = r; }), () => ({ tier: 3 }));
  policy.reset();
  assert.equal(policy.getState('a'), null);

  resolveProbe({ tier: 1, reason: 'ok', changed: true });
  await routed;
  assert.equal(policy.getState('a'), null, 'late probe outcome must not recreate a reset instance');
  assert.equal(policy.snapshot().trackedInstances, 0);
  assert.equal(policy.snapshot().tierCounts.l1, 0);
});

test('M133 adversarial: late async probe settling after detach() must not resurrect the forgotten instance', async () => {
  const { policy, time } = makeHarness({ recoveryCooldownMs: 1000, recoverySuccessThreshold: 2 });
  tripDefaultPolicy({ policy, time }, 'a');
  time.advance(1000);

  let resolveProbe;
  const routed = policy.routeUpdate('a', () => new Promise((r) => { resolveProbe = r; }), () => ({ tier: 3 }));
  assert.equal(policy.detach('a'), true);
  assert.equal(policy.getState('a'), null);

  resolveProbe({ tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  await routed;
  assert.equal(policy.getState('a'), null, 'late probe outcome must not recreate a detached instance');
  assert.equal(policy.snapshot().trackedInstances, 0);
});

test('M133 adversarial: numeric-string reasonCode validation matches numeric validation', () => {
  const { policy } = makeHarness();
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: '-1' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 2, reasonCode: '1.5' }), RangeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: '99' }), RangeError);
  assert.equal(policy.classifyResult('a', { tier: 3, reasonCode: '7' }).reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(policy.classifyResult('a', { tier: 3, reasonCode: ' 7 ' }).reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
});

test('M133 adversarial: observation-only classification preserves the changed flag', () => {
  const { policy } = makeHarness();
  const res = policy._classify('obs', { tier: 3, changed: true, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT }, true);
  assert.equal(res.changed, true);
});

test('M133 adversarial: snapshot() reports pinnedComponents without mutating the caller metricsSink', () => {
  const realMetrics = createMetrics();
  const { policy, time } = makeHarness({ metricsSink: realMetrics });
  tripDefaultPolicy({ policy, time }, 'sink-inst');
  assert.equal(policy.snapshot().tierCounts.pinnedComponents, 1);
  assert.equal(realMetrics.tierCounts.pinnedComponents, 0, 'read-only snapshot must not write back into the caller sink');
});

// makeHarness wraps metricsSink in a forwarding function, which hides the
// object-sink branch; construct the policy directly for the real sink shape.
test('M133 adversarial: snapshot() reads must not write back into a createMetrics() object sink', () => {
  const time = makeClock(0);
  const realMetrics = createMetrics();
  const policy = createFallbackPolicy({
    windowMs: DEFAULT_WINDOW_MS,
    recoveryCooldownMs: 5000,
    clock: time.clock,
    metricsSink: realMetrics,
  });
  tripDefaultPolicy({ policy, time }, 'sink-direct');
  assert.equal(policy.snapshot().tierCounts.pinnedComponents, 1);
  assert.equal(realMetrics.tierCounts.pinnedComponents, 0, 'read-only snapshot must not write back into the caller sink');
});

test('M133 adversarial: an L3 during a rolled-back window must not trip early from future events', () => {
  const { policy, time } = makeHarness({ maxL3PerWindow: 1 });
  time.set(500);
  policy.classifyResult('y', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  assert.equal(policy.classifyResult('y', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED }).circuitOpened, true);

  time.set(100);
  const res = policy.classifyResult('z', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  assert.equal(res.l3EventsInWindow, 1);
  assert.equal(res.circuitOpened, false, 'a single in-window L3 must not exceed maxL3PerWindow=1');
  assert.equal(res.pinned, false);
  // The second in-window L3 at the rolled-back time trips on its own merit.
  assert.equal(policy.classifyResult('z', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED }).circuitOpened, true);
});

test('M133 adversarial: late async bypass L3 settling after reset() must not resurrect the forgotten instance', async () => {
  const { policy, time } = makeHarness();
  tripDefaultPolicy({ policy, time }, 'a');

  let resolveL3;
  const routed = policy.routeUpdate('a', () => assert.fail('pinned must bypass'), () => new Promise((r) => { resolveL3 = r; }));
  policy.reset();
  assert.equal(policy.getState('a'), null);

  resolveL3({ tier: 3, reason: 'circuit-open', reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN });
  await routed;
  assert.equal(policy.getState('a'), null, 'late bypass outcome must not recreate a reset instance');
  assert.equal(policy.snapshot().trackedInstances, 0);
});

// ---------------------------------------------------------------------------
// M202 二次对抗复核（先红后绿）：退避溢出确定性 + diagnose 诚实拒绝不变量。
// 这里只新增回归，不改动既有用例；D1/D2 修复前以下期望为红，修复后转绿。
// ---------------------------------------------------------------------------

test('M202 D1: reopen backoff never overflows nextProbeAt to Infinity (instance must stay recoverable)', () => {
  const { policy, time } = makeHarness({
    pinDurationMs: 1e308,
    maxBackoffMs: 1.5e308,
    maxL3PerWindow: 0,
    recoverySuccessThreshold: 1,
  });
  const r = policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  assert.equal(r.pinned, true);
  assert.equal(r.circuitOpened, true);
  assert.ok(Number.isFinite(r.nextProbeAt), `nextProbeAt must stay finite, got ${r.nextProbeAt}`);
  assert.ok(Number.isFinite(policy.getState('a').cooldownMs));

  // Probe at cooldown expiry fails -> reopen doubles but must cap finitely.
  time.set(r.nextProbeAt);
  policy.classifyResult('a', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  const st = policy.getState('a');
  assert.equal(st.state, POLICY_STATE.OPEN);
  assert.ok(Number.isFinite(st.cooldownMs), `reopened cooldown must stay finite, got ${st.cooldownMs}`);
  assert.ok(Number.isFinite(st.nextProbeAt), `reopened nextProbeAt must stay finite, got ${st.nextProbeAt}`);
  assert.ok(st.nextProbeAt > time.clock(), 'reopened probe must be scheduled in the future, not at Infinity');

  // At the (finite) probe time the instance enters half-open instead of being pinned forever.
  time.set(st.nextProbeAt);
  assert.equal(policy.beforeUpdate('a').action, 'allow', 'half-open probe must be admitted after finite cooldown');
  assert.equal(policy.snapshot().halfOpen.rounds, 2);
});

test('M202 D2a: diagnose skips null/undefined instance entries instead of throwing on property reads', () => {
  const { policy, time } = makeHarness();
  tripDefaultPolicy({ policy, time }, 'real');

  assert.doesNotThrow(() => diagnosePolicySnapshot({ instances: [null, undefined] }));
  const diag = diagnosePolicySnapshot({ instances: [null, undefined, policy.getState('real')] });
  assert.equal(diag.instances.length, 1, 'null/undefined entries are skipped, real entries still diagnosed');
  assert.equal(diag.instances[0].instanceId, 'real');
  assert.equal(diag.instances[0].pinned, true);

  assert.doesNotThrow(() => summarizeFallbackMetrics({}, { instances: [null, undefined] }));
  const summary = summarizeFallbackMetrics({}, { instances: [null, undefined, policy.getState('real')] });
  assert.equal(summary.pinnedCount, 1, 'real pinned instance still counted despite junk neighbours');
  assert.equal(summary.closedCount + summary.pinnedCount + summary.halfOpenCount, 1);
});

test('M202 D2b: diagnose contains hostile instance accessors instead of crashing the summary', () => {
  const hostileState = {};
  Object.defineProperty(hostileState, 'state', { enumerable: true, get() { throw new Error('bang-state'); } });
  const hostilePinned = {};
  Object.defineProperty(hostilePinned, 'pinned', { enumerable: true, get() { throw new Error('bang-pinned'); } });

  assert.doesNotThrow(() => diagnosePolicySnapshot({ instances: [hostileState] }));
  assert.doesNotThrow(() => diagnosePolicySnapshot({ instances: [hostilePinned] }));
  const diag = diagnosePolicySnapshot({ instances: [hostileState, { instanceId: 'ok-inst', state: 'closed' }] });
  assert.ok(diag.instances.some((item) => item.instanceId === 'ok-inst'), 'healthy neighbours survive a hostile entry');

  assert.doesNotThrow(() => summarizeFallbackMetrics({}, { instances: [hostileState] }));
  const summary = summarizeFallbackMetrics({}, { instances: [hostileState, { instanceId: 'ok-inst', pinned: true }] });
  assert.equal(summary.pinnedCount, 1, 'healthy pinned neighbour still counted');
});

test('M202 locks: read paths stay tolerant for untracked/illegal ids while the write path rejects them (unchanged contract)', () => {
  const { policy } = makeHarness();
  for (const bad of [null, undefined, NaN, true, () => {}]) {
    assert.equal(policy.isPinned(bad), false);
    assert.equal(policy.getState(bad), null);
    assert.equal(policy.beforeUpdate(bad).action, 'allow');
    assert.equal(policy.resetInstance(bad), false);
    assert.equal(policy.detach(bad), false);
  }
  assert.equal(policy.snapshot().trackedInstances, 0, 'read paths never create instances');
  assert.throws(() => policy.classifyResult(null, { tier: 1 }), TypeError);
  assert.throws(() => policy.classifyResult('a', { tier: 3, reasonCode: true === true ? 99 : 0 }), RangeError);
});

test('M202 locks: explicit tier wins over failure flags, string reason aliases resolve, _finishBypassL3 never mutates caller object', () => {
  const { policy, time } = makeHarness({ maxL3PerWindow: 0 });
  // Explicit tier:1 stays tier 1 even when failure flags are set (documented normalization order).
  assert.equal(policy.classifyResult('t', { tier: 1, ok: false }).tier, 1);
  assert.equal(policy.classifyResult('t', { tier: 1, failed: true }).reasonCode, 0);
  // Reason string aliases (snake/camel/lower) resolve to canonical codes.
  assert.equal(policy.classifyResult('t', { tier: 3, reason: 'bridgeReject' }).reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(policy.classifyResult('t', { tier: 'L3' }).tier, 3);

  // Pinned bypass returns a view; the caller's shared result object is never mutated.
  policy.classifyResult('pin', { tier: 3, reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  const shared = { tier: 3, reason: 'circuit-open', reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN };
  const out = policy.routeUpdate('pin', () => { throw new Error('must bypass'); }, () => shared);
  assert.equal(out.action, 'bypass-l3');
  assert.equal(shared.action, undefined, 'caller object must not gain policy fields');
  assert.equal(out === shared, false);
  time.advance(0);
});

test('M202 D2c: diagnose safely downgrades hostile nested reason-count accessors', () => {
  const hostileByKey = { BRIDGE_REJECT: 2 };
  Object.defineProperty(hostileByKey, 'BOX_TOLERANCE_EXCEEDED', {
    enumerable: true,
    get() { throw new Error('bang-nested-by-key'); },
  });
  const nestedByKey = {
    instanceId: 'nested-by-key',
    state: POLICY_STATE.OPEN,
    pinned: true,
    reasonCountsByKey: hostileByKey,
  };

  const hostileWindow = { FONT_NOT_VERIFIED_OR_CHAR_MISS: 3 };
  Object.defineProperty(hostileWindow, 'SELF_HEAL_FULL_FAILED', {
    enumerable: true,
    get() { throw new Error('bang-nested-window'); },
  });
  const nestedWindow = {
    instanceId: 'nested-window',
    state: POLICY_STATE.CLOSED,
    windowReasonCounts: hostileWindow,
  };

  const coercive = { EXTRA_KEY_CHANGE: { valueOf() { throw new Error('bang-valueof'); } }, CONTEXT_FINGERPRINT_MISS: 1 };
  const nestedCoercive = {
    instanceId: 'nested-coercive',
    state: POLICY_STATE.CLOSED,
    reasonCountsByKey: coercive,
  };

  const hostileProxyCounts = new Proxy({}, {
    getOwnPropertyDescriptor() { throw new Error('bang-desc'); },
    get() { throw new Error('bang-get'); },
  });
  const nestedProxy = {
    instanceId: 'nested-proxy',
    state: POLICY_STATE.CLOSED,
    reasonCountsByKey: hostileProxyCounts,
  };

  assert.doesNotThrow(() => diagnosePolicySnapshot({
    instances: [nestedByKey, nestedWindow, nestedCoercive, nestedProxy],
  }));
  const diag = diagnosePolicySnapshot({
    instances: [nestedByKey, nestedWindow, nestedCoercive, nestedProxy],
  });

  const byKey = diag.instances.find((item) => item.instanceId === 'nested-by-key');
  assert.equal(byKey.primary.key, 'BRIDGE_REJECT');
  assert.deepEqual(byKey.topReasons.map((item) => [item.key, item.count]), [['BRIDGE_REJECT', 2]]);

  const byWindow = diag.instances.find((item) => item.instanceId === 'nested-window');
  assert.equal(byWindow.primary.key, 'FONT_NOT_VERIFIED_OR_CHAR_MISS');
  assert.deepEqual(byWindow.topReasons.map((item) => [item.key, item.count]), [['FONT_NOT_VERIFIED_OR_CHAR_MISS', 3]]);

  const byCoercive = diag.instances.find((item) => item.instanceId === 'nested-coercive');
  assert.deepEqual(byCoercive.topReasons.map((item) => [item.key, item.count]), [['CONTEXT_FINGERPRINT_MISS', 1]]);

  const byProxy = diag.instances.find((item) => item.instanceId === 'nested-proxy');
  assert.equal(byProxy.primary.key, 'OK');
  assert.deepEqual(byProxy.topReasons, []);

  assert.doesNotThrow(() => summarizeFallbackMetrics({}, {
    instances: [nestedByKey, nestedWindow, nestedCoercive, nestedProxy],
  }));
  const summary = summarizeFallbackMetrics({}, {
    instances: [nestedByKey, nestedWindow, nestedCoercive, nestedProxy],
  });
  assert.equal(summary.pinnedCount, 1);
  assert.ok(summary.diagnosis.instances.some((item) => item.instanceId === 'nested-window'));
});

test('M202 locks: delta-probe honest rejection and coordinator null-id contract unchanged', () => {
  const layout = createDirtyProbeLayout({ slots: [{ slotId: 'a', spans: [[0, 4]] }, { slotId: 'b', spans: [[4, 8]] }] });
  assert.throws(() => layout.collectFromDirtyRanges([[4, 2]]), RangeError);
  assert.throws(() => layout.collectFromDirtyRanges([[0, 4], [NaN, 4]]), RangeError);
  assert.throws(() => layout.collectFromSlotIndices([1.5]), RangeError);
  assert.throws(() => layout.collectChangedSlots('<div>'), TypeError);
  assert.deepEqual([...layout.collectFromSlotOps([{ op: 999999 }])], [], 'unknown opcodes collect nothing instead of fabricating slots');
});
