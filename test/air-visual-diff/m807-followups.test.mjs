// M807 wave19 follow-ups after M727 (visual-diff / gate tools).
// Each test pins one confirmed gap: reverting its fix turns it red.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseCaptureArgs, formatCaptureHelp } from '../../tools/air-visual-diff/capture.mjs';
import { exitCodeForReport, BROWSER_GATE_SCHEMA, BROWSER_GATE_IDS, runBrowserGate } from '../../tools/air-gate/browser-gate.mjs';
import {
  exitCodeForSampleGateReport, SAMPLE_GATE_SCHEMA, SAMPLE_GATE_CHECK_IDS,
  DEFAULT_SAMPLE_GATE_THRESHOLDS, evaluateSampleGate,
} from '../../tools/air-gate/sample-gate.mjs';

test('M807 W1: capture parser refuses non-positive/fractional/NaN numerics at parse time (mirrors compare/matrix labels)', () => {
  assert.throws(() => parseCaptureArgs(['--width', 'abc']), /width must be a positive integer/);
  assert.throws(() => parseCaptureArgs(['--width', '0']), /width must be a positive integer/);
  assert.throws(() => parseCaptureArgs(['--width', '800.5']), /width must be a positive integer/);
  assert.throws(() => parseCaptureArgs(['--height', '-1']), /height must be a positive integer/);
  assert.throws(() => parseCaptureArgs(['--dpr', '-1']), /dpr must be a finite number > 0/);
  assert.throws(() => parseCaptureArgs(['--dpr', '0']), /dpr must be a finite number > 0/);
  assert.throws(() => parseCaptureArgs(['--timeout-ms', '0']), /timeoutMs must be a positive integer/);
  assert.throws(() => parseCaptureArgs(['--timeout-ms', 'abc']), /timeoutMs must be a positive integer/);
  assert.throws(() => parseCaptureArgs(['--settle-ms', '-1']), /settleMs must be a non-negative integer/);
  assert.throws(() => parseCaptureArgs(['--settle-ms', '1.5']), /settleMs must be a non-negative integer/);
  // Valid values still parse (no over-tightening).
  assert.deepEqual(
    parseCaptureArgs(['--width', '800', '--height', '600', '--dpr', '2', '--timeout-ms', '5000', '--settle-ms', '0']),
    { width: 800, height: 600, dpr: 2, timeoutMs: 5000, settleMs: 0 },
  );
  assert.equal(parseCaptureArgs(['--dpr', '1.5']).dpr, 1.5);
  assert.match(formatCaptureHelp(), /positive integer/);
  assert.match(formatCaptureHelp(), /Positional alias/);
});

test('M807 W2: capture parser refuses empty inline, >1 positional, positional+--out, and repeated --out', () => {
  // Empty `--flag=` must not swallow the next argv token.
  assert.throws(() => parseCaptureArgs(['--width=']), /missing value for --width/);
  assert.throws(() => parseCaptureArgs(['--width=', '--height', '900']), /missing value for --width/);
  assert.throws(() => parseCaptureArgs(['--out=']), /missing value for --out/);
  assert.throws(() => parseCaptureArgs(['a.png', 'b.png']), /expected at most one positional/);
  assert.throws(() => parseCaptureArgs(['a.png', '--out', 'b.png']), /positional out and --out both given/);
  assert.throws(() => parseCaptureArgs(['--out', 'a.png', '--out', 'b.png']), /--out given more than once/);
  // Single positional / single --out still work.
  assert.deepEqual(parseCaptureArgs(['only.png']), { positional: ['only.png'] });
  assert.deepEqual(parseCaptureArgs(['--out', 'only.png']), { screenshotPath: 'only.png' });
});

function greenBrowserReport() {
  return {
    schema: BROWSER_GATE_SCHEMA,
    ok: true,
    gates: BROWSER_GATE_IDS.map((id) => ({ id, pass: true, status: 'evaluated', reasons: [] })),
  };
}

test('M807 W3: exitCodeForReport refuses gates with leftover reasons, missing/non-array reasons, bad status, or top-level pass=false', () => {
  assert.equal(exitCodeForReport(greenBrowserReport()), 0);
  const withReason = greenBrowserReport();
  withReason.gates[0].reasons = ['boom'];
  assert.equal(exitCodeForReport(withReason), 1);
  const missingReasons = greenBrowserReport();
  delete missingReasons.gates[0].reasons;
  assert.equal(exitCodeForReport(missingReasons), 1);
  const stringReasons = greenBrowserReport();
  stringReasons.gates[0].reasons = 'boom';
  assert.equal(exitCodeForReport(stringReasons), 1);
  const badStatus = greenBrowserReport();
  badStatus.gates[0].status = 'bogus';
  assert.equal(exitCodeForReport(badStatus), 1);
  const topPassFalse = greenBrowserReport();
  topPassFalse.pass = false;
  assert.equal(exitCodeForReport(topPassFalse), 1);
  // A forged skipped gate with empty reasons is not a real skipped gate.
  const forgedSkipped = greenBrowserReport();
  forgedSkipped.gates[0].status = 'skipped';
  assert.equal(exitCodeForReport(forgedSkipped), 1);
});

test('M807 W3b: real skipped browser gates (with explanatory reason) still exit 0 via runBrowserGate shape', async () => {
  // Build a minimal all-green report using the real makeGate semantics:
  // skipped gates carry their skip reason and pass=true.
  const report = greenBrowserReport();
  const pixel = report.gates.find((g) => g.id === 'pixel');
  pixel.status = 'skipped';
  pixel.reasons = ['pixel gate skipped: no golden PNG configured'];
  assert.equal(exitCodeForReport(report), 0);
  // And a genuinely evaluated green gate with empty reasons is the normal path.
  assert.equal(exitCodeForReport(greenBrowserReport()), 0);
  // runBrowserGate is exported and never fabricates a green without reasons
  // on evaluated gates: with no driver it must fail closed (exit 1 either way).
  const failed = await runBrowserGate({ driver: null });
  assert.equal(exitCodeForReport(failed), 1);
});

function greenSampleReport() {
  const checks = {};
  for (const id of SAMPLE_GATE_CHECK_IDS) checks[id] = { id, pass: true, status: 'evaluated', reasons: [] };
  return {
    schema: SAMPLE_GATE_SCHEMA,
    pass: true,
    ok: true,
    reasons: [],
    thresholds: { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
    checks,
    failedChecks: [],
  };
}

test('M807 W4: exitCodeForSampleGateReport refuses extra threshold keys and failed-status checks flipped green', () => {
  assert.equal(exitCodeForSampleGateReport(greenSampleReport()), 0);
  const extraKey = greenSampleReport();
  extraKey.thresholds.bogus = 1;
  assert.equal(exitCodeForSampleGateReport(extraKey), 1);
  const failedStatus = greenSampleReport();
  failedStatus.checks[SAMPLE_GATE_CHECK_IDS[0]].status = 'failed';
  assert.equal(exitCodeForSampleGateReport(failedStatus), 1);
  const bogusStatus = greenSampleReport();
  bogusStatus.checks[SAMPLE_GATE_CHECK_IDS[0]].status = 'bogus';
  assert.equal(exitCodeForSampleGateReport(bogusStatus), 1);
  // Real skipped visual check (status skipped, pass true, empty reasons) stays green.
  const skippedVisual = greenSampleReport();
  const visual = skippedVisual.checks.visual;
  assert.ok(visual, 'visual check present');
  visual.status = 'skipped';
  assert.equal(exitCodeForSampleGateReport(skippedVisual), 0);
  // Real evaluateSampleGate output is never misread as green when it fails.
  assert.equal(exitCodeForSampleGateReport(evaluateSampleGate({})), 1);
});
