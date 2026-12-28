// M1512 fake-green gate closure tests: run-sample strict screenshot / steps
// hard gates (L1 screenshot.errors, L3 stepsPass, L4 zero-size click, L8 canvas
// fallback rescue, L9 stepsTimedOut) and the sample-gate defense-in-depth
// cross-checks (the gate recomputes its own AND and never trusts
// sampleReport.pass alone).
//
// Pure Node only — no Chrome launch, no network. PNG fixtures are generated in
// memory with the audit png-diff encoder; temp dirs live under os.tmpdir() and
// are removed after each test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  STEP_METRICS_EXPRESSION,
  STEP_SELECTOR_EXPRESSION,
  buildSampleReport,
  executeRunnerSteps,
  runSample,
  sanitizeSteps,
  shapeCheckpoint,
  shapeStepResult,
} from '../../tools/air-sample-runner/run-sample.mjs';
import { captureSampleScreenshot } from '../../tools/air-sample-runner/screenshot.mjs';
import {
  evaluateSampleGate,
  exitCodeForSampleGateReport,
} from '../../tools/air-gate/sample-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  createFakeSampleServer,
  createFakeSlot,
  makePassingProbe,
  makePassingSample,
} from './fixtures.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function makeSolidPng(level = 0) {
  const width = 8;
  const height = 8;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = level;
    data[i + 1] = level;
    data[i + 2] = level;
    data[i + 3] = 255;
  }
  return encodePng({ width, height, data });
}

const PNG = makeSolidPng(0);

function cleanScreenshot(overrides = {}) {
  return {
    via: 'cdp',
    fallback: false,
    attempts: 1,
    errors: [],
    stageBacking: { width: 800, height: 600, canvasId: 'stage' },
    settle: { stable: true, polls: 5 },
    ...overrides,
  };
}

function baseCaptured(overrides = {}) {
  return {
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: PNG,
    screenshot: cleanScreenshot(),
    consoleMessages: [],
    pageErrors: [],
    ...overrides,
  };
}

const CLEAN_STEPS = [
  shapeStepResult({ index: 0, type: 'wait', ok: true, detail: 'waited 5ms', elapsedMs: 5 }),
  shapeStepResult({ index: 1, type: 'eval', ok: true, result: '{"ok":true,"width":120,"height":40}', elapsedMs: 2 }),
];

function cleanStepCaptured(overrides = {}) {
  return baseCaptured({
    steps: CLEAN_STEPS,
    checkpoints: [],
    stepsTimedOut: false,
    ...overrides,
  });
}

function cleanStepReport(overrides = {}) {
  return buildSampleReport(cleanStepCaptured(overrides), { stepsCount: CLEAN_STEPS.length });
}

// Failure codes introduced by the M1412/M1512 strict hard gates. A report
// whose pre-fix failedChecks are empty had every legacy gate green, i.e. the
// old runner returned pass:true / exit 0 for that evidence.
const NEW_GATE_FAILURE_CODES = new Set([
  'screenshot-errors',
  'screenshot-settle',
  'screenshot-fallback',
  'steps-failed',
  'steps-timeout',
  'checkpoint-metrics',
]);

function preFixFailures(report) {
  return report.failedChecks.filter((code) => !NEW_GATE_FAILURE_CODES.has(code));
}

// Strict sample-gate input: identical original/air PNG bytes so the gate's
// default tol=0 pixel check passes while every report cross-check runs.
function gateInput(sampleReport, overrides = {}) {
  return {
    gameId: 'brick-breaker',
    sampleReport,
    sampleExitCode: sampleReport.pass === true ? 0 : 1,
    originalBytes: PNG,
    airBytes: PNG,
    ...overrides,
  };
}

// Simulates a forged/self-reported report claiming pass with no stated
// failures; the gate must recompute the AND and still reject the defect.
function forgedPassReport(report, overrides = {}) {
  return { ...report, pass: true, ok: true, failedChecks: [], reasons: [], ...overrides };
}

function assertGateFails(sampleReport, checkId, reasonPattern, overrides = {}) {
  const gate = evaluateSampleGate(gateInput(sampleReport, overrides));
  assert.equal(gate.pass, false, gate.reasons.join('; '));
  assert.equal(gate.checks[checkId].pass, false, `expected ${checkId} check to fail; reasons=${gate.reasons.join('; ')}`);
  if (reasonPattern) {
    assert.ok(
      gate.checks[checkId].reasons.some((r) => reasonPattern.test(r)),
      `missing ${reasonPattern} in ${checkId} reasons: ${gate.checks[checkId].reasons.join('; ')}`,
    );
  }
  assert.equal(exitCodeForSampleGateReport(gate), 1);
  return gate;
}

function createShotCdp(options = {}) {
  const calls = [];
  const base64 = Buffer.from(PNG).toString('base64');
  return {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params });
      const expr = String(params.expression || '');
      if (method === 'Page.captureScreenshot') {
        return options.capture ? options.capture() : { data: base64 };
      }
      if (method === 'Runtime.evaluate') {
        if (expr.includes('toDataURL')) {
          return options.canvas === undefined
            ? { result: { value: JSON.stringify({ ok: true, dataUrl: `data:image/png;base64,${base64}` }) } }
            : options.canvas;
        }
        return { result: { value: true } };
      }
      return {};
    },
  };
}

function createStepCdp(options = {}) {
  const calls = [];
  const screenshotBytes = options.screenshotBytes || PNG;
  return {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params });
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate') {
        if (expr === STEP_METRICS_EXPRESSION) {
          const metrics = options.metrics !== undefined ? options.metrics : { present: true, frameCount: 9 };
          return { result: { value: metrics === null ? null : JSON.stringify(metrics) } };
        }
        if (expr === STEP_SELECTOR_EXPRESSION) {
          return {
            result: {
              value: JSON.stringify(options.probe !== undefined
                ? options.probe
                : { ok: true, x: 10, y: 10, width: 20, height: 20 }),
            },
          };
        }
        if (expr.includes('stageBacking')) {
          return {
            result: {
              value: JSON.stringify({
                ok: true,
                stable: true,
                polls: 1,
                stageBacking: { width: 800, height: 600, canvasId: 'stage' },
              }),
            },
          };
        }
        return { result: { value: true } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from(screenshotBytes).toString('base64') };
      }
      return {};
    },
  };
}

function fakeRunDeps(captureFn) {
  return {
    startServerFn: async () => createFakeSampleServer({}),
    acquireBrowserSlot: async () => createFakeSlot(),
    captureFn,
  };
}

// ---- positive control ----

test('m1512 positive control: clean step-bearing report + sample-gate still pass', () => {
  const report = cleanStepReport();
  assert.equal(report.pass, true, report.reasons.join('; '));
  assert.equal(report.ok, true);
  assert.equal(report.stepsPass, true);
  assert.equal(report.steps.pass, true);
  assert.equal(report.steps.timedOut, false);
  assert.equal(report.stepsTimedOut, false);
  assert.equal(report.screenshot.present, true);
  assert.ok(report.screenshot.byteLength > 0);
  assert.equal(report.screenshot.fallback, false);
  assert.equal(report.screenshot.settleStable, true);
  assert.deepEqual(report.screenshot.errors, []);
  assert.deepEqual(report.failedChecks, []);
  assert.deepEqual(report.reasons, []);

  const gate = evaluateSampleGate(gateInput(report));
  assert.equal(gate.pass, true, gate.reasons.join('; '));
  assert.equal(gate.checks.sample.pass, true);
  assert.equal(gate.checks.screenshot.pass, true);
  assert.equal(gate.checks.visual.pass, true);
  assert.equal(exitCodeForSampleGateReport(gate), 0);

  // Zero-step diagnostic run stays green and the gate accepts the legacy
  // shape without relying on stepsPass / stepsTimedOut fields.
  const zeroStep = buildSampleReport(baseCaptured());
  assert.equal(zeroStep.pass, true, zeroStep.reasons.join('; '));
  assert.equal(zeroStep.stepsPass, null);
  assert.equal(zeroStep.stepsTimedOut, false);
  const legacy = { ...zeroStep };
  delete legacy.steps;
  delete legacy.stepsPass;
  delete legacy.stepsTimedOut;
  delete legacy.checkpoints;
  const zeroGate = evaluateSampleGate(gateInput(legacy));
  assert.equal(zeroGate.pass, true, zeroGate.reasons.join('; '));
});

// ---- negative cases (each independently turns pass/gate false) ----

test('m1512 (1) L1: screenshot.errors settle CDP timeout fails report (wt-1396 b-deck regression shape)', () => {
  const report = buildSampleReport(cleanStepCaptured({
    screenshot: cleanScreenshot({
      attempts: 1,
      errors: ['stage settle failed: CDP Runtime.evaluate timed out after 40000ms'],
      settle: { stable: null, polls: null },
    }),
  }), { stepsCount: CLEAN_STEPS.length });

  // Pre-fix evidence: bytes present, steps green, zero DOM/console errors and
  // clean diagnostics — the old runner only checked screenshot.present and
  // returned pass:true / exit 0 (reasons/failures were empty).
  assert.equal(report.screenshot.present, true);
  assert.ok(report.screenshot.byteLength > 0);
  assert.equal(report.screenshot.errors.length, 1);
  assert.equal(report.stepsPass, true);
  assert.equal(report.zeroDom.pass, true);
  assert.equal(report.console.pass, true);
  assert.equal(report.console.consoleErrorCount, 0);
  assert.equal(report.console.pageErrorCount, 0);
  assert.equal(report.diagnostics.present, true);
  assert.deepEqual(preFixFailures(report), [], 'every pre-fix gate was green for this evidence');

  assert.equal(report.pass, false);
  assert.equal(report.ok, false);
  assert.ok(report.failedChecks.includes('screenshot-errors'));
  assert.ok(report.reasons.some((r) => /screenshot capture recorded errors: 1/.test(r)));
  assert.ok(report.reasons.some((r) => /CDP Runtime\.evaluate timed out after 40000ms/.test(r)));

  // Defense-in-depth: a forged pass:true report with the same screenshot errors fails the gate.
  assertGateFails(forgedPassReport(report), 'screenshot', /screenshot\.errors non-empty/);
});

test('m1512 (2) L1/L2: settleStable=false fails report even with errors=[] and bytes present', () => {
  const report = buildSampleReport(cleanStepCaptured({
    screenshot: cleanScreenshot({ settle: { stable: false, polls: 60 } }),
  }), { stepsCount: CLEAN_STEPS.length });
  assert.equal(report.screenshot.present, true);
  assert.equal(report.screenshot.settleStable, false);
  assert.deepEqual(report.screenshot.errors, []);
  assert.deepEqual(preFixFailures(report), []);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('screenshot-settle'));
  assert.ok(report.reasons.some((r) => /settleStable=false/.test(r)));

  assertGateFails(forgedPassReport(report), 'screenshot', /settleStable === false/);
});

test('m1512 (3) L8: canvas toDataURL fallback capture never passes (with or without errors)', async () => {
  // (a) Real helper path: CDP capture fails, canvas toDataURL rescues bytes.
  const cdp = createShotCdp({ capture: () => ({ data: '' }) });
  const shot = await captureSampleScreenshot(cdp, 's', {
    settleExpression: false,
    waitFrames: false,
    sleep: () => Promise.resolve(),
  });
  assert.equal(shot.via, 'canvas-toDataURL');
  assert.equal(shot.fallback, true);
  assert.ok(shot.bytes instanceof Uint8Array && shot.bytes.byteLength > 0);
  assert.ok(shot.errors.length >= 2);
  const realReport = buildSampleReport(cleanStepCaptured({
    screenshotBytes: shot.bytes,
    screenshot: {
      via: shot.via,
      fallback: shot.fallback,
      attempts: shot.attempts,
      errors: shot.errors,
      stageBacking: shot.stageBacking,
      settle: shot.settle,
    },
  }), { stepsCount: CLEAN_STEPS.length });
  assert.equal(realReport.screenshot.present, true);
  assert.equal(realReport.screenshot.byteLength, shot.bytes.byteLength);
  assert.equal(realReport.screenshot.fallback, true);
  assert.equal(realReport.pass, false);
  assert.ok(realReport.failedChecks.includes('screenshot-errors'));
  assert.ok(realReport.failedChecks.includes('screenshot-fallback'));

  // (b) Fallback with NO recorded error strings: the dedicated fallback gate
  //     still fails and present stays byte-length honest while pass is false.
  const noErrors = buildSampleReport(cleanStepCaptured({
    screenshot: cleanScreenshot({ via: 'canvas-toDataURL', fallback: true, attempts: 2, errors: [] }),
  }), { stepsCount: CLEAN_STEPS.length });
  assert.equal(noErrors.screenshot.present, true);
  assert.equal(noErrors.screenshot.fallback, true);
  assert.equal(noErrors.screenshot.via, 'canvas-toDataURL');
  assert.deepEqual(noErrors.screenshot.errors, []);
  assert.deepEqual(preFixFailures(noErrors), []);
  assert.equal(noErrors.pass, false);
  assert.ok(noErrors.failedChecks.includes('screenshot-fallback'));
  assert.ok(noErrors.reasons.some((r) => /canvas-toDataURL fallback/.test(r)));

  // (c) `via` alone marks fallback even without the boolean flag.
  const viaOnly = buildSampleReport(cleanStepCaptured({
    screenshot: cleanScreenshot({ via: 'canvas-toDataURL' }),
  }), { stepsCount: CLEAN_STEPS.length });
  assert.equal(viaOnly.screenshot.fallback, true);
  assert.equal(viaOnly.pass, false);
  assert.ok(viaOnly.failedChecks.includes('screenshot-fallback'));

  // (d) A clean CDP capture reports fallback=false.
  const shotOk = await captureSampleScreenshot(createShotCdp({}), 's', {
    settleExpression: false,
    waitFrames: false,
    sleep: () => Promise.resolve(),
  });
  assert.equal(shotOk.via, 'cdp');
  assert.equal(shotOk.fallback, false);
  assert.equal(shotOk.errors.length, 0);

  // (e) sample-gate rejects a forged report whose screenshot fell back.
  assertGateFails(forgedPassReport(noErrors), 'screenshot', /fallback === true/);
});

test('m1512 (4) L3: one failed step fails report.pass even with clean screenshot and zero DOM/page errors', () => {
  const steps = [
    shapeStepResult({ index: 0, type: 'wait', ok: true, elapsedMs: 3 }),
    shapeStepResult({ index: 1, type: 'click', ok: false, error: 'element not found for selector #play', elapsedMs: 5 }),
  ];
  const report = buildSampleReport(baseCaptured({
    steps,
    checkpoints: [],
    stepsTimedOut: false,
  }), { stepsCount: 2 });
  assert.equal(report.screenshot.present, true);
  assert.deepEqual(report.screenshot.errors, []);
  assert.equal(report.zeroDom.pass, true);
  assert.equal(report.console.pageErrorCount, 0);
  assert.equal(report.stepsPass, false);
  assert.equal(report.steps.pass, false);
  assert.equal(report.stepsTimedOut, false);
  assert.equal(report.pass, false);
  assert.equal(report.ok, false);
  assert.ok(report.failedChecks.includes('steps-failed'));
  assert.ok(report.reasons.some((r) => /scripted steps failed/.test(r)));
  assert.ok(report.reasons.some((r) => /element not found/.test(r)));

  // A caller-reported stepsPass:false is never overridden by a clean step list.
  const explicitFalse = buildSampleReport(baseCaptured({
    steps: CLEAN_STEPS,
    checkpoints: [],
    stepsTimedOut: false,
    stepsPass: false,
  }), { stepsCount: CLEAN_STEPS.length });
  assert.equal(explicitFalse.stepsPass, false);
  assert.equal(explicitFalse.pass, false);
  assert.ok(explicitFalse.failedChecks.includes('steps-failed'));

  // sample-gate rejects a forged pass:true report with stepsPass:false (AND cross-check).
  assertGateFails(forgedPassReport(cleanStepReport(), { stepsPass: false }), 'sample', /stepsPass === false/);
});

test('m1512 (5) L9: stepsTimedOut=true fails report.pass, mirrors at top level, and flips runSample exit code', async () => {
  const withSteps = buildSampleReport(cleanStepCaptured({ stepsTimedOut: true }), { stepsCount: CLEAN_STEPS.length });
  assert.equal(withSteps.stepsTimedOut, true);
  assert.equal(withSteps.steps.timedOut, true);
  assert.equal(withSteps.stepsPass, false);
  assert.equal(withSteps.pass, false);
  assert.ok(withSteps.failedChecks.includes('steps-timeout'));
  assert.ok(withSteps.failedChecks.includes('steps-failed'));
  assert.ok(withSteps.reasons.some((r) => /scripted steps timed out/.test(r)));

  // Timeout with no recorded steps list still fails (previously skipped the gate).
  const bareTimeout = buildSampleReport(baseCaptured({ steps: null, stepsTimedOut: true }));
  assert.equal(bareTimeout.stepsTimedOut, true);
  assert.equal(bareTimeout.stepsPass, false);
  assert.equal(bareTimeout.pass, false);
  assert.ok(bareTimeout.failedChecks.includes('steps-timeout'));
  assert.ok(bareTimeout.failedChecks.includes('steps-failed'));

  // End-to-end: executeRunnerSteps budget exhaustion sets timedOut=true and
  // every step records the budget failure.
  const fakeNow = () => { fakeNow.t += 100; return fakeNow.t; };
  fakeNow.t = 0;
  const out = await executeRunnerSteps({
    cdp: createStepCdp({}),
    sessionId: 's1',
    width: 1000,
    height: 900,
    stepsTimeoutMs: 10,
    now: fakeNow,
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([{ type: 'wait', ms: 1 }, { type: 'wait', ms: 1 }]));
  assert.equal(out.timedOut, true);
  assert.equal(out.stepsPass, false);
  assert.equal(out.steps.length, 2);
  assert.ok(out.steps.every((s) => s.ok === false));
  assert.match(out.steps[0].error, /steps budget exhausted/);
  const budgetReport = buildSampleReport(baseCaptured({
    steps: out.steps,
    checkpoints: out.checkpoints,
    stepsTimedOut: out.timedOut,
  }), { stepsCount: 2 });
  assert.equal(budgetReport.stepsTimedOut, true);
  assert.equal(budgetReport.pass, false);
  assert.ok(budgetReport.failedChecks.includes('steps-timeout'));

  await withTempDir('air-m1512-exit-', async (tmpDir) => {
    const runOpts = (reportPath) => ({
      gameId: 'brick-breaker',
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    });
    const cleanResult = await runSample(runOpts(path.join(tmpDir, 'out', 'clean', 'report.json')), fakeRunDeps(async () => ({
      chromePath: 'C:/fake/chrome.exe',
      chromeVersion: 'Chrome/159.0',
      sample: makePassingSample(),
      probe: makePassingProbe(),
      screenshotBytes: PNG,
      screenshot: cleanScreenshot(),
      consoleMessages: [],
      pageErrors: [],
      timedOut: false,
      steps: CLEAN_STEPS,
      checkpoints: [],
      stepsTimedOut: false,
    })));
    assert.equal(cleanResult.report.pass, true, cleanResult.report.reasons.join('; '));
    assert.equal(cleanResult.exitCode, 0);

    const timedOutResult = await runSample(runOpts(path.join(tmpDir, 'out', 'timeout', 'report.json')), fakeRunDeps(async () => ({
      chromePath: 'C:/fake/chrome.exe',
      chromeVersion: 'Chrome/159.0',
      sample: makePassingSample(),
      probe: makePassingProbe(),
      screenshotBytes: PNG,
      screenshot: cleanScreenshot(),
      consoleMessages: [],
      pageErrors: [],
      timedOut: false,
      steps: CLEAN_STEPS,
      checkpoints: [],
      stepsTimedOut: true,
    })));
    assert.equal(timedOutResult.report.pass, false);
    assert.equal(timedOutResult.report.stepsTimedOut, true);
    assert.equal(timedOutResult.exitCode, 1);
    assert.ok(timedOutResult.report.failedChecks.includes('steps-timeout'));

    const shotErrResult = await runSample(runOpts(path.join(tmpDir, 'out', 'shoterr', 'report.json')), fakeRunDeps(async () => ({
      chromePath: 'C:/fake/chrome.exe',
      chromeVersion: 'Chrome/159.0',
      sample: makePassingSample(),
      probe: makePassingProbe(),
      screenshotBytes: PNG,
      screenshot: cleanScreenshot({
        errors: ['stage settle failed: CDP Runtime.evaluate timed out after 40000ms'],
        settle: { stable: null, polls: null },
      }),
      consoleMessages: [],
      pageErrors: [],
      timedOut: false,
      steps: CLEAN_STEPS,
      checkpoints: [],
      stepsTimedOut: false,
    })));
    assert.equal(shotErrResult.report.pass, false);
    assert.equal(shotErrResult.exitCode, 1);
    assert.ok(shotErrResult.report.failedChecks.includes('screenshot-errors'));
  });
});

test('m1512 (6) L4: zero-size click target step rejection propagates to report.pass=false', async () => {
  const cdp = createStepCdp({ probe: { ok: false, error: 'element has zero-size box' } });
  const out = await executeRunnerSteps({
    cdp,
    sessionId: 's1',
    width: 1000,
    height: 900,
    outDir: os.tmpdir(),
    sleep: () => Promise.resolve(),
  }, sanitizeSteps([{ type: 'click', selector: '#zero' }]));
  assert.equal(out.steps.length, 1);
  assert.equal(out.steps[0].type, 'click');
  assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
  assert.match(out.steps[0].error, /zero-size/);
  assert.equal(out.stepsPass, false);
  assert.equal(out.timedOut, false);

  const report = buildSampleReport(baseCaptured({
    steps: out.steps,
    checkpoints: out.checkpoints,
    stepsTimedOut: out.timedOut,
  }), { stepsCount: 1 });
  assert.equal(report.stepsPass, false);
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('steps-failed'));
  assert.ok(report.reasons.some((r) => /zero-size/.test(r)));
  assert.deepEqual(preFixFailures(report), [], 'only the steps gate failed; legacy gates were green');
});

test('m1512 (7) sample-gate: step-bearing report missing stepsPass fails; legacy no-steps report stays accepted', () => {
  const report = cleanStepReport();
  assert.equal(report.pass, true);
  const withoutStepsPass = { ...report };
  delete withoutStepsPass.stepsPass;
  assertGateFails(forgedPassReport(withoutStepsPass), 'sample', /stepsPass is not true/);

  // A legacy/synthetic fixture with no steps evidence at all keeps passing.
  const legacy = buildSampleReport(baseCaptured());
  const legacyReport = { ...legacy };
  delete legacyReport.steps;
  delete legacyReport.stepsPass;
  delete legacyReport.stepsTimedOut;
  delete legacyReport.checkpoints;
  assert.equal(legacyReport.pass, true);
  const legacyGate = evaluateSampleGate(gateInput(legacyReport));
  assert.equal(legacyGate.pass, true, legacyGate.reasons.join('; '));
  assert.equal(legacyGate.checks.sample.pass, true);
  assert.equal(legacyGate.checks.screenshot.pass, true);
});

test('m1512 (8) sample-gate conflict self-report: forged pass:true still fails on stepsPass=false or screenshot.errors', () => {
  // pass:true + ok:true + empty failedChecks/reasons, but stepsPass:false.
  assertGateFails(forgedPassReport(cleanStepReport(), { stepsPass: false }), 'sample', /stepsPass === false/);

  // pass forged true while top-level stepsTimedOut is true.
  assertGateFails(forgedPassReport(cleanStepReport(), { stepsTimedOut: true }), 'sample', /stepsTimedOut === true/);

  // pass forged true while screenshot.errors is non-empty.
  const errReport = buildSampleReport(cleanStepCaptured({
    screenshot: cleanScreenshot({
      errors: ['stage settle failed: CDP Runtime.evaluate timed out after 40000ms'],
      settle: { stable: null, polls: null },
    }),
  }), { stepsCount: CLEAN_STEPS.length });
  assertGateFails(forgedPassReport(errReport), 'screenshot', /screenshot\.errors non-empty/);

  // pass forged true + stepsPass true while the steps list carries a failed step.
  assertGateFails(forgedPassReport(cleanStepReport(), {
    steps: {
      list: [{ index: 0, type: 'click', ok: false, error: 'element has zero-size box' }],
      count: 1,
      pass: true,
      timedOut: false,
    },
  }), 'sample', /failed step/);

  // pass forged true while the screenshot fell back to canvas toDataURL.
  const fallbackReport = cleanStepReport({
    screenshot: cleanScreenshot({ via: 'canvas-toDataURL', fallback: true, errors: [] }),
  });
  assertGateFails(forgedPassReport(fallbackReport), 'screenshot', /fallback === true/);

  // pass forged true while screenshot.via only names the fallback path.
  const viaReport = cleanStepReport({
    screenshot: cleanScreenshot({ via: 'canvas-toDataURL', fallback: false, errors: [] }),
  });
  assertGateFails(forgedPassReport(viaReport), 'screenshot', /fallback === true/);
});

test('m1512 (9) checkpoint metrics.present=false can never yield ok:true (step execution + report + gate)', async () => {
  await withTempDir('air-m1512-cp-', async (tmpDir) => {
    const cdp = createStepCdp({ metrics: { present: false, frameCount: 4 } });
    const out = await executeRunnerSteps({
      cdp,
      sessionId: 's1',
      width: 1000,
      height: 900,
      outDir: tmpDir,
      sleep: () => Promise.resolve(),
    }, sanitizeSteps([{ type: 'screenshot', name: 'hud' }]));
    assert.equal(out.steps.length, 1);
    assert.equal(out.steps[0].ok, false, JSON.stringify(out.steps[0]));
    assert.match(out.steps[0].error, /metrics\.present !== true/);
    assert.equal(out.stepsPass, false);
    assert.deepEqual(out.checkpoints, []);
    assert.equal(fs.existsSync(path.join(tmpDir, 'checkpoints', 'hud.png')), false);

    // Forged report: step claims ok:true while its checkpoint has metrics.present=false.
    const forged = buildSampleReport(baseCaptured({
      steps: [shapeStepResult({ index: 0, type: 'screenshot', ok: true, checkpointName: 'hud', byteLength: 10 })],
      checkpoints: [shapeCheckpoint({
        name: 'hud',
        path: path.join(tmpDir, 'checkpoints', 'hud.png'),
        byteLength: 10,
        via: 'cdp',
        metrics: { present: false },
      })],
      stepsTimedOut: false,
    }), { stepsCount: 1 });
    assert.equal(forged.stepsPass, true, 'the step record alone looks ok');
    assert.equal(forged.pass, false);
    assert.ok(forged.failedChecks.includes('checkpoint-metrics'));
    assert.ok(forged.reasons.some((r) => /checkpoint metrics missing/.test(r)));

    // Gate defense-in-depth: forged pass:true report with a metrics-less checkpoint fails sample check.
    const badCheckpointReport = forgedPassReport(cleanStepReport(), {
      checkpoints: [shapeCheckpoint({
        name: 'hud',
        path: path.join(tmpDir, 'checkpoints', 'hud.png'),
        byteLength: 10,
        via: 'cdp',
        metrics: { present: false },
      })],
    });
    assertGateFails(badCheckpointReport, 'sample', /metrics\.present === true/);
  });
});
