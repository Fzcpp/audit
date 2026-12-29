// M48 round-3 regression tests for review r1 non-blocking P2 items (P2-1, P2-2).
// Pure Node only: fake drivers and in-memory PNG bytes, never launches a browser.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  evaluateFinalFormGate,
  runFinalFormGate,
  exitCodeForFinalFormGateReport,
  FINAL_FORM_GATE_CHECK_IDS,
} from '../../tools/air-gate/final-form-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function makePng(width = 8, height = 8, fill = [10, 20, 30, 255]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return encodePng({ width, height, data });
}

const GOLDEN = makePng();

function validSnapshot(overrides = {}) {
  return {
    engine: 'air-native',
    ready: true,
    frameCount: 6,
    layoutCount: 2,
    drawnBoxes: 1,
    drawnTextRuns: 1,
    drawnGlyphs: 4,
    drawCalls: 2,
    nonBlankSample: { alphaPixelRatio: 0.4 },
    renderedRuns: [
      { kind: 'text', rect: [4, 4, 40, 12], text: 'Score 10', instanceIndex: 0 },
      { kind: 'box', rect: [0, 0, 8, 8], instanceIndex: 1 },
    ],
    lastFrame: {
      frameMs: 14, layoutMs: null, buildMs: 1.5, uploadMs: null, drawMs: 2,
      instanceCount: 2, drawCalls: 2, textureUploads: 0,
    },
    timing: { bootPrewarmMs: 4, mountMs: 10, firstFrameMs: 11 },
    ...overrides,
  };
}

function validProbe(overrides = {}) {
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvasVisible: true,
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    queryLog: ['canvas.getContext("webgl2")', 'gl.drawArrays(gl.TRIANGLES, 0, 3)'],
    diagnostics: validSnapshot(),
    ...overrides,
  };
}

function baseInput(overrides = {}) {
  return {
    probe: validProbe(),
    goldenPng: GOLDEN,
    screenshotBytes: GOLDEN,
    expectedRuns: ['Score 10'],
    ...overrides,
  };
}

function sampleReport(overrides = {}) {
  return {
    schema: 'air-sample-runner/1',
    pass: true,
    ok: true,
    gameId: 'brick-breaker',
    mode: 'webgl2',
    failedChecks: [],
    reasons: [],
    zeroDom: {
      pass: true,
      probe: {
        canvasCount: 1, visibleCanvasCount: 1, canvasId: 'air-canvas',
        canvasVisible: true, visibleNonCanvasCount: 0, visibleNonCanvas: [],
      },
      reasons: [],
    },
    diagnostics: { present: true, mode: 'webgl2', frameCount: 6, errorCount: 0, scripts: { executed: 1, failed: 0 } },
    screenshot: { present: true, byteLength: GOLDEN.byteLength, via: 'cdp', fallback: false, errors: [] },
    ...overrides,
  };
}

function assertFailsClosed(report, checkId) {
  assert.equal(report.pass, false, `expected pass:false, got reasons ${JSON.stringify(report.reasons)}`);
  assert.equal(report.ok, false);
  assert.equal(exitCodeForFinalFormGateReport(report), 1);
  assert.ok(report.failedChecks.includes(checkId), `expected failedChecks ${JSON.stringify(report.failedChecks)} to include ${checkId}`);
  assert.equal(report.checks[checkId].pass, false);
  assert.ok(report.checks[checkId].reasons.length > 0);

  const forged = structuredClone(report);
  forged.pass = true;
  forged.ok = true;
  forged.failedChecks = [];
  forged.reasons = [];
  assert.equal(exitCodeForFinalFormGateReport(forged), 1);
}

// ---- P2-1: sampleGateReport whitelisted but never read ----

test('M48 R3 P2-1: input.sampleGateReport fails config closed as unknown input key (review repro)', () => {
  const failingSampleGate = {
    schema: 'air-sample-gate/1',
    pass: false,
    ok: false,
    failedChecks: ['visual'],
    reasons: ['pixel diff'],
    checks: {},
  };
  const r = evaluateFinalFormGate(baseInput({ sampleGateReport: failingSampleGate }));
  assertFailsClosed(r, 'config');
  assertFailsClosed(r, 'pixel');
  assert.ok(r.checks.config.reasons.some((x) => x.includes('unknown input option: sampleGateReport')));

  // Even a clean-looking air-sample-gate/1 payload is not part of the input contract.
  const cleanLooking = { ...failingSampleGate, pass: true, ok: true, failedChecks: [], reasons: [] };
  assertFailsClosed(evaluateFinalFormGate(baseInput({ sampleGateReport: cleanLooking })), 'config');
  assertFailsClosed(evaluateFinalFormGate(baseInput({ sampleGateReport: null })), 'config');
});

// ---- P2-1: sampleReport vs report duplicate alias slots ----

test('M48 R3 P2-1: simultaneous sampleReport + report fails config closed even when clean sampleReport masks failing report (review repro)', () => {
  const failingReport = sampleReport({
    pass: false,
    ok: false,
    failedChecks: ['visual'],
    reasons: ['pixel mismatch'],
  });
  const masked = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport(),
    report: failingReport,
  }));
  assertFailsClosed(masked, 'config');
  assert.ok(masked.checks.config.reasons.some((x) => x.includes('sampleReport and report are aliases')));

  // Identical objects, reverse pick order, undefined-valued key, or failing sampleReport + clean report all fail config.
  const sameRef = sampleReport();
  assertFailsClosed(evaluateFinalFormGate(baseInput({ sampleReport: sameRef, report: sameRef })), 'config');
  assertFailsClosed(evaluateFinalFormGate(baseInput({ report: sampleReport(), sampleReport: failingReport })), 'config');
  assertFailsClosed(evaluateFinalFormGate(baseInput({ report: sampleReport(), sampleReport: undefined })), 'config');
});

test('M48 R3 P2-1: report alias alone still works identically to sampleReport alone', () => {
  const viaReport = evaluateFinalFormGate(baseInput({ report: sampleReport() }));
  const viaSampleReport = evaluateFinalFormGate(baseInput({ sampleReport: sampleReport() }));
  assert.equal(viaReport.pass, true, viaReport.reasons.join('; '));
  assert.deepEqual(viaReport, viaSampleReport);

  const failingViaReport = evaluateFinalFormGate(baseInput({
    report: sampleReport({ pass: false, ok: false, failedChecks: ['visual'], reasons: ['pixel mismatch'] }),
  }));
  assertFailsClosed(failingViaReport, 'sample');
});

// ---- P2-1: input.probe vs options.probe ----

test('M48 R3 P2-1: options.probe is rejected on config instead of being silently masked by input.probe (review repro)', () => {
  const cleanProbe = validProbe();
  const dirtyProbe = validProbe({ canvasCount: 5, visibleCanvasCount: 5 });
  const r = evaluateFinalFormGate(baseInput({ probe: cleanProbe }), { probe: dirtyProbe });
  assertFailsClosed(r, 'config');
  assert.ok(r.checks.config.reasons.some((x) => x.includes('unknown options option: probe')));

  // options.probe alone (without input.probe) also fails config and never silently passes.
  const optOnly = evaluateFinalFormGate(
    { goldenPng: GOLDEN, screenshotBytes: GOLDEN, expectedRuns: ['Score 10'] },
    { probe: cleanProbe },
  );
  assertFailsClosed(optOnly, 'config');
  assertFailsClosed(optOnly, 'zero-dom');
});

// ---- P2-2: runBrowserGateArgs accepted but never read in runFinalFormGate ----

test('M48 R3 P2-2: runFinalFormGate rejects runBrowserGateArgs before calling runBrowserGateFn (review repro)', async () => {
  let calls = 0;
  const fakeRunBrowserGate = async () => {
    calls += 1;
    return { schema: 'air-browser-gate/1', ok: true, gates: [] };
  };
  const fakeDriver = {
    evaluate: async () => validProbe(),
    screenshotPng: async () => GOLDEN,
  };

  for (const badArgs of [{ customFlag: true }, { bogus: 1 }, {}, null, 'x']) {
    const r = await runFinalFormGate(
      { driver: fakeDriver, goldenPng: GOLDEN, expectedRuns: ['Score 10'], runBrowserGateArgs: badArgs },
      { runBrowserGateFn: fakeRunBrowserGate, screenshotBytesFn: async () => GOLDEN },
    );
    assertFailsClosed(r, 'config');
    assert.ok(r.checks.config.reasons.some((x) => x.includes('unknown runFinalFormGate options option: runBrowserGateArgs')));
  }
  assert.equal(calls, 0, 'runBrowserGateFn must never be called when runBrowserGateArgs is supplied');
});

test('M48 R3 P2-2: module source no longer documents or whitelists removed slots or unused deps', () => {
  const src = readFileSync(new URL('../../tools/air-gate/final-form-gate.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('runBrowserGateArgs'), false);
  assert.equal(src.includes('sampleGateReport'), true); // only in docstring explaining it fails unknown-key closed
  assert.equal(src.includes('deps.evaluateSampleGateFn'), false);
  assert.equal(src.includes('from \'./sample-gate.mjs\''), true); // DEFAULT_SAMPLE_GATE_THRESHOLDS only
  assert.equal(src.includes('evaluateSampleGate,'), false);
});

test('M48 R3 hygiene: new regression test and gate module use LF, no drive letters, windowValid:false and perfClaim:false', () => {
  for (const rel of ['tools/air-gate/final-form-gate.mjs', 'test/air-gate/m48-final-form-r3-regression.test.mjs']) {
    const text = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF`);
    assert.equal(new RegExp('[A-Za-z]:[\\\\/]').test(text), false, `${rel} must not hardcode drive letters`);
  }
  const r = evaluateFinalFormGate(baseInput());
  assert.equal(r.pass, true, r.reasons.join('; '));
  assert.equal(r.windowValid, false);
  assert.equal(r.perfClaim, false);
  assert.deepEqual(Object.keys(r.checks), [...FINAL_FORM_GATE_CHECK_IDS]);
});
