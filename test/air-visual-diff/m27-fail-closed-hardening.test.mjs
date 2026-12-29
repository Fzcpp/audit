// M27: fail-closed hardening for suite-gate aggregation, steps-evidence
// requirement, and baseline comparison. Pure Node, injected fakes only —
// no Chrome is launched by any test in this file.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateEntryResult,
  buildSuiteReport,
  buildSuiteMarkdownReport,
} from '../../tools/air-visual-diff/suite-gate.mjs';
import {
  buildBaseline,
  compareToBaseline,
  parseBaseline,
} from '../../tools/air-visual-diff/baseline.mjs';
import { evaluateVisualDiffThresholds } from '../../tools/air-visual-diff/report.mjs';

function cleanRun(overrides = {}) {
  return {
    ok: true,
    exitCode: 0,
    report: {
      pass: true,
      stepsPass: true,
      console: { consoleErrorCount: 0, pageErrorCount: 0 },
      diagnostics: { mode: 'webgl2-3d' },
    },
    screenshotPath: '/fake/shot.png',
    screenshotBytes: new Uint8Array([137, 80, 78, 71]),
    ...overrides,
  };
}

// ---- suite-gate: steps evidence ----

test('M27 suite-gate: entry with steps configured requires measured stepsPass evidence', () => {
  const entry = { id: 'x', gameId: 'brick-breaker', stepsPath: '/fake/steps.json', screens: [] };
  const noEvidence = cleanRun();
  delete noEvidence.report.stepsPass;
  const missing = evaluateEntryResult(entry, noEvidence, []);
  assert.equal(missing.pass, false);
  assert.ok(missing.reasons.some((r) => r.includes('steps evidence missing')), missing.reasons.join('; '));

  const nullSteps = cleanRun({ report: { pass: true, stepsPass: null, console: { consoleErrorCount: 0, pageErrorCount: 0 }, diagnostics: { mode: 'webgl2-3d' } } });
  assert.equal(evaluateEntryResult(entry, nullSteps, []).pass, false);

  const emptyList = cleanRun({ report: { pass: true, stepsPass: null, steps: { list: [] }, console: { consoleErrorCount: 0, pageErrorCount: 0 }, diagnostics: { mode: 'webgl2-3d' } } });
  assert.equal(evaluateEntryResult(entry, emptyList, []).pass, false);

  // Measured evidence passes.
  assert.equal(evaluateEntryResult(entry, cleanRun(), []).pass, true);
  const listEvidence = cleanRun({ report: { pass: true, steps: { list: [{ type: 'eval', ok: true }] }, console: { consoleErrorCount: 0, pageErrorCount: 0 }, diagnostics: { mode: 'webgl2-3d' } } });
  assert.equal(evaluateEntryResult(entry, listEvidence, []).pass, true);
});

test('M27 suite-gate: entries without steps configured are unaffected by the steps-evidence rule', () => {
  const run = cleanRun();
  delete run.report.stepsPass;
  assert.equal(evaluateEntryResult({ id: 'x', gameId: 'brick-breaker', screens: [] }, run, []).pass, true);
  // DEFAULT_SUITE shape: stepsPath explicitly null means no steps configured.
  assert.equal(evaluateEntryResult({ id: 'x', gameId: 'brick-breaker', stepsPath: null, screens: [] }, run, []).pass, true);
});

// ---- suite-gate: report aggregation ----

test('M27 suite-gate: empty verdict list fails closed (no evidence is not a pass)', () => {
  const report = buildSuiteReport([]);
  assert.equal(report.pass, false);
  assert.equal(report.ok, false);
  assert.equal(report.summary.total, 0);
  assert.equal(report.summary.passed, 0);
  // Markdown for a missing/garbage report must not claim success either.
  const md = buildSuiteMarkdownReport(undefined);
  assert.ok(md.includes('未通过'), md.slice(0, 400));
  assert.ok(!md.includes('全部通过'), md.slice(0, 400));
});

test('M27 suite-gate: forged greens (pass flipped over reasons/screens) are refused at aggregation', () => {
  const forgedReasons = buildSuiteReport([{ id: 'x', gameId: 'g', pass: true, reasons: ['bad'], screens: [] }]);
  assert.equal(forgedReasons.pass, false);
  const forgedScreen = buildSuiteReport([{ id: 'x', gameId: 'g', pass: true, reasons: [], screens: [{ name: 's', pass: true, reasons: ['bad'] }] }]);
  assert.equal(forgedScreen.pass, false);
  assert.equal(forgedScreen.entries[0].screens[0].pass, false);
  const forgedScreenFlag = buildSuiteReport([{ id: 'x', gameId: 'g', pass: true, reasons: [], screens: [{ name: 's', pass: false, reasons: ['bad'] }] }]);
  assert.equal(forgedScreenFlag.pass, false);
  // A genuinely clean verdict still passes.
  const clean = buildSuiteReport([{ id: 'x', gameId: 'g', pass: true, reasons: [], screens: [{ name: 's', pass: true, reasons: [] }] }]);
  assert.equal(clean.pass, true);
});

// ---- baseline comparison ----

test('M27 baseline: both-null measured fields drift instead of matching vacuously', () => {
  const cell = {
    gameId: 'brick-breaker',
    viewport: { width: 10, height: 10, dpr: 1 },
    diffPixels: null, diffRatio: null, inkMass: null, maxChannelDiff: null, hotspotTiles: null,
    identical: false,
  };
  const result = compareToBaseline([cell], buildBaseline([cell]));
  assert.equal(result.pass, false);
  assert.equal(result.cells[0].status, 'drift');
  assert.ok(result.reasons.some((r) => r.includes('missing evidence')), result.reasons.join('; '));
});

test('M27 baseline: fully measured identical cells still match', () => {
  const cell = {
    gameId: 'brick-breaker',
    viewport: { width: 8, height: 8, dpr: 1 },
    diffPixels: 0, diffRatio: 0, inkMass: 0, maxChannelDiff: 0, hotspotTiles: 0,
    identical: true,
  };
  assert.equal(compareToBaseline([cell], buildBaseline([cell])).pass, true);
  // And a baseline written/read through JSON keeps matching.
  const roundTripped = parseBaseline(JSON.stringify(buildBaseline([cell])));
  assert.equal(compareToBaseline([cell], roundTripped).pass, true);
});

// ---- visual-diff thresholds: forged inconsistent diffs ----

test('M27 thresholds: inconsistent forged diff stats fail the ladder even under loose budgets', () => {
  const loose = { maxDiffPixels: 1000, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 0, tolerance: 0 };
  const forged = {
    totalPixels: 100, countedPixels: 100, diffPixels: 0, diffRatio: 0,
    maxChannelDiff: 99, inkMass: 0.9, meanAbsDiff: 200, tolerance: 0,
  };
  const verdict = evaluateVisualDiffThresholds(forged, loose);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some((r) => r.includes('inconsistent')), verdict.reasons.join('; '));
});
