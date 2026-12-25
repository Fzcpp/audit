import test from 'node:test';
import assert from 'node:assert/strict';

import { CASES, CATEGORIES, runAllCases, runCase } from './cases.mjs';
import { createInteractionHarness } from './harness.mjs';

test('M1 public interaction suite: registry covers six categories with unique ids', () => {
  assert.ok(CASES.length >= 24, `expected >=24 public cases, got ${CASES.length}`);
  const ids = new Set(CASES.map((c) => c.id));
  assert.equal(ids.size, CASES.length, 'case ids unique');
  for (const cat of CATEGORIES) {
    const n = CASES.filter((c) => c.category === cat).length;
    assert.ok(n >= 3, `category ${cat} has ${n} cases (need >=3)`);
  }
});

test('M1 public interaction suite: 100% pass with live negative controls', () => {
  const report = runAllCases();
  const failures = report.results.filter((r) => r.status !== 'pass');
  assert.equal(
    failures.length,
    0,
    `failures: ${failures.map((f) => `${f.id}: ${f.detail && f.detail.error}`).join('; ')}`,
  );
  assert.equal(report.passRate, 1, 'pass rate must be exactly 100%');
  assert.equal(report.failed, 0);
  assert.equal(report.negativesOk, report.total, 'every case reports a passing negative control');
  for (const r of report.results) {
    assert.equal(r.negative.ok, true, `${r.id} negative control: ${r.negative.detail}`);
  }
});

test('M1 public interaction suite: no case is skipped or todo', () => {
  for (const def of CASES) {
    assert.equal(typeof def.run, 'function', `${def.id} must define a runnable body`);
    const r = runCase(def);
    assert.equal(r.status, 'pass', `${def.id} must run (not skip): ${r.detail && r.detail.error}`);
  }
});

test('M1 suite teeth: perturbed scroll expectation is rejected by rect assertion', () => {
  const h = createInteractionHarness();
  try {
    h.setScrollTop(120);
    h.commitScroll();
    const rect = h.cardBodyRect('card-0');
    // Unscrolled expectation (base Y) must NOT match the scrolled rect.
    assert.ok(Math.abs(rect[1] - 100) > 0.05, 'unscrolled expectation correctly rejected');
    // A +1px perturbed expectation must also be rejected at 0.05px tolerance.
    assert.ok(Math.abs(rect[1] - (100 - 120 + 1)) > 0.05, '+1px perturbed expectation rejected');
  } finally {
    h.dispose();
  }
});

test('M1 suite teeth: blank-point click fabricates no target', () => {
  const h = createInteractionHarness();
  try {
    h.clickLog.length = 0;
    const res = h.clickAt(500, 2000);
    assert.equal(res.dispatched, false);
    assert.equal(h.clickLog.length, 0);
  } finally {
    h.dispose();
  }
});

test('M1 suite harness is browser-free and pure Node (no DOM globals required)', () => {
  assert.equal(typeof document, 'undefined');
  const h = createInteractionHarness();
  try {
    assert.ok(h.plan.components.length >= 28, 'shell + 22 cards + 5 hand cards mounted');
    assert.ok(h.plan.pool.slotCount > 0);
    const snap = h.runtime.snapshotMetrics();
    assert.equal(typeof snap.tierCounts.l1, 'number');
  } finally {
    h.dispose();
  }
});
