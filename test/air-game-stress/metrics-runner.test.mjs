import test from 'node:test';
import assert from 'node:assert/strict';
import {
  percentile,
  mean,
  summarizeRaf,
  computeCpuMetrics,
  summarizeDispatch,
} from '../../tools/air-game-stress/metrics.mjs';
import {
  summarizeReport,
} from '../../tools/air-game-stress/orchestrate.mjs';
import {
  GAME_PLANS,
  REPORT_SCHEMA,
  WINDOW_VALID,
  WINDOW_VALID_REASONS,
} from '../../tools/air-game-stress/run-game-stress.mjs';
import { buildStressInitScript, exprVisibleText } from '../../tools/air-game-stress/page-scripts.mjs';

test('percentile uses nearest-rank and returns null on empty', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.equal(mean([2, 4]), 3);
  assert.equal(mean([]), null);
});

test('summarizeRaf: video-50Hz sample ring -> fps + percentiles', () => {
  const snapshot = {
    count: 100,
    totalCallbacks: 100,
    truncated: false,
    cbDur: new Array(100).fill(2),
    intervals: new Array(99).fill(20),
  };
  const raf = summarizeRaf(snapshot, 2);
  assert.equal(raf.fps, 50);
  assert.equal(raf.callbackDurationP50Ms, 2);
  assert.equal(raf.callbackDurationP95Ms, 2);
  assert.equal(raf.intervalP50Ms, 20);
  assert.equal(summarizeRaf(null, 2), null);
  // missing wall clock -> fps null, not Infinity/0
  const noWall = summarizeRaf(snapshot, null);
  assert.equal(noWall.fps, null);
  assert.equal(noWall.callbackDurationP50Ms, 2);
});

test('computeCpuMetrics: missing metric yields null (never 0)', () => {
  const before = { TaskDuration: 1.0, ScriptDuration: 0.5, LayoutDuration: 0.1, RecalcStyleDuration: 0.05, LayoutCount: 10, RecalcStyleCount: 20 };
  const after = { TaskDuration: 1.4, ScriptDuration: 0.7, LayoutDuration: 0.15, RecalcStyleDuration: 0.07, LayoutCount: 25, RecalcStyleCount: 31 };
  const cpu = computeCpuMetrics(before, after, 2);
  assert.ok(Math.abs(cpu.taskBusyRatio - 0.2) < 1e-9);
  assert.ok(Math.abs(cpu.scriptRatio - 0.1) < 1e-9);
  assert.ok(Math.abs(cpu.layoutRatio - 0.025) < 1e-9);
  assert.ok(Math.abs(cpu.recalcStyleRatio - 0.01) < 1e-9);
  assert.equal(cpu.layoutCountDelta, 15);
  assert.equal(cpu.recalcStyleCountDelta, 11);

  const partial = computeCpuMetrics({ TaskDuration: 1.0 }, { TaskDuration: 1.5 }, 2);
  assert.equal(partial.taskBusyRatio, 0.25);
  assert.equal(partial.scriptRatio, null);
  assert.equal(partial.layoutRatio, null);
  assert.equal(partial.recalcStyleRatio, null);
  assert.equal(partial.layoutCountDelta, null);

  const noWall = computeCpuMetrics(before, after, 0);
  assert.equal(noWall.wallSec, null);
  assert.equal(noWall.taskBusyRatio, null);
});

test('summarizeDispatch computes lag stats and tolerates error entries', () => {
  const s = summarizeDispatch([1, 2, 3, 4, 100], 5, false);
  assert.equal(s.eventCount, 5);
  assert.equal(s.dispatchedCount, 5);
  assert.equal(s.p95Ms, 100);
  assert.equal(s.maxMs, 100);
  const empty = summarizeDispatch([], 0, false);
  assert.equal(empty.p50Ms, null);
  assert.equal(empty.maxMs, null);
});

test('windowValid is hard-false in constants, plan table and report summary', () => {
  assert.equal(WINDOW_VALID, false);
  assert.deepEqual(WINDOW_VALID_REASONS, ['development-slot-window-no-chrome-lock']);
  assert.equal(REPORT_SCHEMA, 'audit-game-stress-report/1');
  for (const id of ['metro-dash', 'clash-royale', 'brick-breaker', 'boxhead']) {
    const plan = GAME_PLANS[id];
    assert.ok(plan, `plan exists for ${id}`);
    assert.equal(typeof plan.entryTextRe, 'string');
    assert.equal(typeof plan.clickTextRe, 'string');
    assert.ok(plan.settleMs > 0);
    assert.ok(plan.maxEntryClicks >= 1);
  }
  const fake = {
    gateOk: false,
    meaningful: false,
    games: [{
      game: 'metro-dash',
      status: 'complete-not-equivalent',
      arms: [{ arm: 'orig', runIndex: 0, enteredGameplay: false, metrics: null }],
      gate: { equivalenceOk: false, meaningful: false, meaningfulReason: 'x', perArm: { orig: { reasons: ['a'] }, audit: { reasons: ['b'] } } },
    }],
  };
  const sum = summarizeReport(fake);
  assert.equal(sum.windowValid, false);
  assert.deepEqual(sum.windowValidReasons, ['development-slot-window-no-chrome-lock']);
  assert.equal(sum.games[0].windowValid, false);
  assert.equal(sum.games[0].equivalenceOk, false);
  assert.equal(sum.games[0].meaningful, false);
  // gateOk / meaningful self-report false wins (AND with recomputed)
  assert.equal(sum.gateOk, false);
  assert.equal(sum.meaningful, false);
});

test('injected init script and page expressions are self-contained browser JS (no node:, no import)', () => {
  const script = buildStressInitScript();
  assert.ok(script.includes('__stressRaf'));
  assert.ok(script.includes('Float64Array'));
  assert.ok(script.includes('__pageErrors'));
  assert.ok(!script.includes('node:'));
  assert.ok(!script.includes('import '));
  assert.ok(!script.includes('TextEncoder') && !script.includes('TextDecoder'));
  for (const arm of ['orig', 'audit']) {
    const expr = exprVisibleText(arm);
    assert.ok(expr.startsWith('(() =>'));
    assert.ok(!expr.includes('node:'));
  }
});
