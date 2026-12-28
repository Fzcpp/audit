import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FALLBACK_DIAGNOSES,
  getFallbackDiagnosis,
  diagnoseFallback,
  diagnoseReasons,
  diagnosePolicySnapshot,
  summarizeFallbackMetrics,
} from '../../src/fallback-policy/diagnose.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

// M1185: public-contract invariants for diagnose.mjs.
// The diagnose/summarize read paths accept untrusted snapshot-shaped data
// (caller-built metrics bags, hostile getters, alien primitives). They must
// degrade to the documented UNKNOWN/zero defaults instead of throwing
// alien TypeErrors or leaking NaN/Infinity into reports.

test('invariant: diagnoseFallback never throws for unprintable or hostile identifiers', () => {
  const nullProto = Object.create(null);
  let out;
  assert.doesNotThrow(() => { out = diagnoseFallback(nullProto); });
  assert.equal(out.key, 'UNKNOWN');
  assert.equal(out.known, false);
  assert.equal(out.code, null);
  assert.match(out.description, /未识别的降级原因标识/);

  const hostileToString = { toString() { throw new Error('bang-toString'); } };
  assert.doesNotThrow(() => { out = diagnoseFallback(hostileToString); });
  assert.equal(out.key, 'UNKNOWN');
  assert.equal(out.code, null);

  const hostileValueOf = { valueOf() { throw new Error('bang-valueOf'); } };
  assert.doesNotThrow(() => { out = diagnoseFallback(hostileValueOf); });
  assert.equal(out.key, 'UNKNOWN');
});

test('invariant: non-finite numeric identifiers surface code null, never NaN/Infinity', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const out = diagnoseFallback(bad);
    assert.equal(out.code, null, `code for ${String(bad)} must be null`);
    assert.equal(out.key, 'UNKNOWN');
    assert.equal(out.known, false);
    assert.equal(out.level, 'L3');
  }
  // Finite but out-of-range numbers keep surfacing verbatim (documented UNKNOWN shape).
  assert.equal(diagnoseFallback(99).code, 99);
  assert.equal(diagnoseFallback(99).known, false);
});

test('invariant: known flag is uniform across known and unknown diagnoses', () => {
  const known = diagnoseFallback(FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(known.known, true);
  const knownWithExtra = diagnoseFallback(FALLBACK_REASON_CODES.BRIDGE_REJECT, { note: 'x' });
  assert.equal(knownWithExtra.known, true);
  assert.deepEqual(knownWithExtra.extra, { note: 'x' });
  assert.equal(diagnoseFallback('UNKNOWN_KEY').known, false);
  for (const item of FALLBACK_DIAGNOSES) {
    assert.equal(item.known, true, `entry ${item.key} must carry known:true`);
    assert.equal(item.recommendation, item.suggestion);
    assert.equal(item.fix, item.suggestion);
  }
});

test('invariant: exported FALLBACK_DIAGNOSES is deeply frozen at the triggerExamples surface', () => {
  assert.equal(Object.isFrozen(FALLBACK_DIAGNOSES), true);
  const admission = FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL];
  assert.equal(Object.isFrozen(admission), true);
  assert.ok(Array.isArray(admission.triggerExamples));
  assert.equal(Object.isFrozen(admission.triggerExamples), true);
  assert.throws(() => { admission.triggerExamples.push('polluted'); }, TypeError);
  assert.deepEqual([...admission.triggerExamples], ['text-slot-not-isolated', 'width-changed', 'state-patch-missing', 'g0-miss']);
});

test('invariant: diagnoseReasons object form applies per-key meta and sanitizes values', () => {
  const meta = { note: 'hello' };
  const out = diagnoseReasons({ BRIDGE_REJECT: 2, OTHER: 1 }, { BRIDGE_REJECT: meta });
  assert.equal(out.length, 2);
  const bridge = out.find((item) => item.key === 'BRIDGE_REJECT');
  assert.equal(bridge.count, 2);
  assert.equal(bridge.extra, meta, 'object-form meta must reach the matching diagnosis');
  const other = out.find((item) => item.key === 'OTHER');
  assert.equal(other.count, 1);
  assert.equal(other.extra, undefined);
});

test('invariant: diagnoseReasons contains hostile element/value accessors', () => {
  const hostileArr = [FALLBACK_REASON_CODES.BRIDGE_REJECT];
  Object.defineProperty(hostileArr, '0', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('bang-elem'); },
  });
  let out;
  assert.doesNotThrow(() => { out = diagnoseReasons(hostileArr); });
  assert.equal(out.length, 1);
  assert.equal(out[0].key, 'UNKNOWN');
  assert.equal(out[0].known, false);

  const hostileVal = {};
  Object.defineProperty(hostileVal, 'BRIDGE_REJECT', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('bang-val'); },
  });
  assert.doesNotThrow(() => { out = diagnoseReasons(hostileVal); });
  assert.equal(out[0].count, 0);

  assert.doesNotThrow(() => { out = diagnoseReasons({ BRIDGE_REJECT: Symbol('s') }); });
  assert.equal(out[0].count, 0);
  assert.doesNotThrow(() => { out = diagnoseReasons({ BRIDGE_REJECT: { valueOf() { throw new Error('bang-v'); } } }); });
  assert.equal(out[0].count, 0);
});

test('invariant: diagnosePolicySnapshot tolerates null/hostile options and hostile snapshot accessors', () => {
  assert.doesNotThrow(() => diagnosePolicySnapshot({ instances: [] }, null));
  assert.deepEqual(diagnosePolicySnapshot({ instances: [] }, null).instances, []);
  assert.deepEqual(diagnosePolicySnapshot({ instances: [] }, 42).instances, []);

  const hostileOpts = {};
  Object.defineProperty(hostileOpts, 'topN', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('bang-topN'); },
  });
  assert.doesNotThrow(() => diagnosePolicySnapshot({ instances: [] }, hostileOpts));

  const hostileSnap = {};
  Object.defineProperty(hostileSnap, 'instances', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('bang-instances'); },
  });
  let diag;
  assert.doesNotThrow(() => { diag = diagnosePolicySnapshot(hostileSnap); });
  assert.deepEqual(diag.instances, []);
  assert.deepEqual(diag.circuits, []);
});

test('invariant: pinned report numeric fields are sanitized (no NaNms suggestion)', () => {
  const diag = diagnosePolicySnapshot({
    instances: [{
      instanceId: 'x',
      pinned: true,
      retryAfterMs: 'abc',
      cooldownMs: 'xyz',
      l3EventsInWindow: 'nope',
    }],
  });
  const report = diag.instances[0];
  assert.equal(report.retryAfterMs, 0);
  assert.equal(report.cooldownMs, 0);
  assert.equal(report.l3EventsInWindow, 0);
  assert.doesNotMatch(report.suggestion, /NaN/);
  assert.match(report.suggestion, /剩余冷却约 0ms/);
});

test('invariant: summarizeFallbackMetrics sanitizes alien numeric coercions everywhere', () => {
  // Symbol inside the array form previously threw TypeError from Number().
  let summary;
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics({ fallbackCounts: [Symbol('s')] }); });
  assert.ok(summary.fallbackCounts.every((n) => Number.isFinite(n) && n === 0));
  assert.equal(summary.totalFallbackReasons, 0);
  assert.equal(summary.l1HitRate, 0);

  // Throwing valueOf inside the array form.
  assert.doesNotThrow(() => {
    summary = summarizeFallbackMetrics({ fallbackCounts: [{ valueOf() { throw new Error('bang-v'); } }] });
  });
  assert.ok(summary.fallbackCounts.every((n) => Number.isFinite(n)));

  // Symbol inside tierCounts / keyed map / scalar policy fields.
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics({ tierCounts: { l1: Symbol('s') } }); });
  assert.ok(Number.isFinite(summary.l1HitRate));
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics({ fallbackReasons: { BRIDGE_REJECT: Symbol('s') } }); });
  assert.equal(summary.fallbackCounts[FALLBACK_REASON_CODES.BRIDGE_REJECT], 0);
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics({}, { pinnedCount: Symbol('s') }); });
  assert.equal(summary.pinnedCount, 0);
});

test('invariant: summarizeFallbackMetrics contains hostile getters and key-enumeration proxies', () => {
  const hostileTierMetrics = { fallbackCounts: [1, 2] };
  Object.defineProperty(hostileTierMetrics, 'tierCounts', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('bang-tierCounts'); },
  });
  let summary;
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics(hostileTierMetrics); });
  assert.ok(Number.isFinite(summary.l1HitRate));
  assert.equal(summary.fallbackCounts[0], 1);

  const hostileTierCounts = {};
  Object.defineProperty(hostileTierCounts, 'l1', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('bang-l1'); },
  });
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics({ tierCounts: hostileTierCounts }); });
  assert.ok(Number.isFinite(summary.l1HitRate));

  const hostileSrc = new Proxy({}, {
    ownKeys() { throw new Error('bang-keys'); },
    getOwnPropertyDescriptor() { return { value: 1, enumerable: true, configurable: true }; },
    get() { return 1; },
  });
  assert.doesNotThrow(() => { summary = summarizeFallbackMetrics({ fallbackReasonCounts: hostileSrc }); });
  assert.ok(summary.fallbackCounts.every((n) => Number.isFinite(n)));
  assert.ok(Number.isFinite(summary.totalFallbackReasons));
});

test('invariant: stateless instances count as closed and never leak into circuits', () => {
  const summary = summarizeFallbackMetrics({}, { instances: [{ instanceId: 'x' }] });
  assert.equal(summary.closedCount, 1);
  assert.equal(summary.pinnedCount, 0);
  assert.equal(summary.halfOpenCount, 0);
  assert.equal(summary.circuits.length, 0, 'a stateless (closed) instance is not a circuit');

  const diag = diagnosePolicySnapshot({ instances: [{ instanceId: 'x' }] });
  assert.equal(diag.instances[0].state, 'closed');
  assert.deepEqual(diag.circuits, []);
});

test('review P2-1: phase-only instances read one effective state across diagnose and summary', () => {
  const cases = [
    { phase: 'open', pinned: 1, halfOpen: 0, closed: 0, circuits: 1 },
    { phase: 'half-open', pinned: 0, halfOpen: 1, closed: 0, circuits: 1 },
    { phase: 'closed', pinned: 0, halfOpen: 0, closed: 1, circuits: 0 },
  ];
  for (const item of cases) {
    const snap = { instances: [{ instanceId: 'x', phase: item.phase }] };
    const summary = summarizeFallbackMetrics({}, snap);
    assert.equal(summary.pinnedCount, item.pinned, `summary pinnedCount for phase ${item.phase}`);
    assert.equal(summary.halfOpenCount, item.halfOpen, `summary halfOpenCount for phase ${item.phase}`);
    assert.equal(summary.closedCount, item.closed, `summary closedCount for phase ${item.phase}`);
    assert.equal(summary.circuits.length, item.circuits, `summary circuits for phase ${item.phase}`);
    assert.equal(summary.diagnosis.instances[0].state, item.phase);
    assert.equal(summary.diagnosis.circuits.length, item.circuits, `diagnosis circuits for phase ${item.phase}`);
    const diag = diagnosePolicySnapshot(snap);
    assert.equal(diag.instances[0].state, item.phase);
    assert.equal(diag.circuits.length, item.circuits);
  }
});

test('review P2-2: diagnosePolicySnapshot top-level counts are non-negative integers (floored, never NaN/negative)', () => {
  const cases = [
    [{ pinnedCount: 2.7 }, 'pinnedCount', 2],
    [{ pinnedCount: -3 }, 'pinnedCount', 0],
    [{ pinnedCount: true }, 'pinnedCount', 1],
    [{ pinnedCount: [3] }, 'pinnedCount', 3],
    [{ pinnedCount: '4' }, 'pinnedCount', 4],
    [{ pinnedCount: Symbol('s') }, 'pinnedCount', 0],
    [{ halfOpenCount: -2 }, 'halfOpenCount', 0],
    [{ halfOpenCount: 1.9 }, 'halfOpenCount', 1],
    [{ closedCount: -2 }, 'closedCount', 0],
    [{ closedCount: 2.5 }, 'closedCount', 2],
    [{ closedCount: Symbol('s') }, 'closedCount', 0],
  ];
  for (const [snap, field, expected] of cases) {
    let diag;
    assert.doesNotThrow(() => { diag = diagnosePolicySnapshot(snap); });
    assert.equal(diag[field], expected, `${field} sanitization for ${String(snap[field])}`);
    assert.ok(Number.isInteger(diag[field]) && diag[field] >= 0 && Number.isFinite(diag[field]));
  }
  // The pinnedInstances-length fallback still applies when pinnedCount is absent.
  assert.equal(diagnosePolicySnapshot({ pinnedInstances: [{}, {}] }).pinnedCount, 2);
});

test('review P2-3: UNKNOWN description presents string identifiers verbatim, other values via String()', () => {
  assert.equal(
    diagnoseFallback('UNKNOWN_KEY').description,
    '未识别的降级原因标识：UNKNOWN_KEY',
  );
  const hostile = { toString() { throw new Error('bang'); } };
  assert.equal(diagnoseFallback(hostile).description, '未识别的降级原因标识：[unprintable]');
});

test('locks: documented valid lookups and summaries are unchanged', () => {
  assert.equal(getFallbackDiagnosis(FALLBACK_REASON_CODES.BRIDGE_REJECT).key, 'BRIDGE_REJECT');
  assert.equal(getFallbackDiagnosis('BRIDGE_REJECT').code, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(getFallbackDiagnosis('bridgeReject').code, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(getFallbackDiagnosis('bridge_reject').code, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(getFallbackDiagnosis(' 7 ').code, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(getFallbackDiagnosis('NOPE'), null);
  assert.equal(getFallbackDiagnosis(99), null);
  // -0 resolves to the OK entry exactly like +0.
  assert.equal(getFallbackDiagnosis(-0).key, 'OK');
  assert.equal(diagnoseFallback(-0).code, 0);

  // No-extra diagnoses return the shared frozen entry verbatim.
  assert.equal(diagnoseFallback(FALLBACK_REASON_CODES.BRIDGE_REJECT), FALLBACK_DIAGNOSES[FALLBACK_REASON_CODES.BRIDGE_REJECT]);

  // Array-form diagnoseReasons keeps per-index meta.
  const arr = diagnoseReasons([FALLBACK_REASON_CODES.BRIDGE_REJECT, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(arr[0].extra, { a: 1 });
  assert.deepEqual(arr[1].extra, { b: 2 });
  assert.equal(arr[0].key, 'BRIDGE_REJECT');

  // Valid metrics summary math (mirrors policy.test.mjs expectations).
  const summary = summarizeFallbackMetrics({
    tierCounts: { l1: 70, l2: 20, l3: 10 },
    fallbackCounts: new Array(12).fill(0).map((_, code) => (code === 0 ? 70 : code * 2)),
  }, null);
  assert.equal(summary.l1HitRate, 0.7);
  assert.ok(Math.abs(summary.l1HitRate + summary.l2HitRate + summary.l3HitRate - 1) < 1e-12);
  assert.equal(summary.byReason.length, 12);
  assert.equal(summary.fallbackCounts[FALLBACK_REASON_CODES.BRIDGE_REJECT], 14);
  assert.equal(summary.topReasons[0].key, 'OTHER');
  const shareSum = summary.reasonShare.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(shareSum - 1) < 1e-12);

  // topN is still honored for well-formed options.
  const diag = diagnosePolicySnapshot({
    instances: [{
      instanceId: 'locks-inst',
      state: 'closed',
      reasonCountsByKey: { BRIDGE_REJECT: 3, L1_ADMISSION_FAIL: 2 },
    }],
  }, { topN: 1 });
  assert.equal(diag.instances[0].topReasons.length, 1);
  assert.equal(diag.instances[0].topReasons[0].key, 'BRIDGE_REJECT');
  assert.equal(diag.instances[0].primary.key, 'BRIDGE_REJECT');
});
