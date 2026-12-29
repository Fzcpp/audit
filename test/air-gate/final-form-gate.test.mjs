// M48: final-form AIR canvas gate regression checks.
// Pure Node only: no browser, Chrome, Playwright or child_process is used.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  evaluateFinalFormGate,
  runFinalFormGate,
  exitCodeForFinalFormGateReport,
  FINAL_FORM_GATE_SCHEMA,
  FINAL_FORM_GATE_CHECK_IDS,
  FINAL_FORM_GATE_SCHEMA_VERSION,
} from '../../tools/air-gate/final-form-gate.mjs';
import * as barrel from '../../tools/air-gate/index.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function makePng(width = 8, height = 8, fill = [10, 20, 30, 255], mutate = null) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  if (mutate) mutate(data);
  return encodePng({ width, height, data });
}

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

const GOLDEN = makePng();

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
    stepsPass: null,
    zeroDom: {
      pass: true,
      probe: {
        canvasCount: 1, visibleCanvasCount: 1, canvasId: 'air-canvas',
        canvasVisible: true, visibleNonCanvasCount: 0, visibleNonCanvas: [],
      },
    },
    diagnostics: { present: true, mode: 'webgl2', frameCount: 6, errorCount: 0, scripts: { executed: 1, failed: 0 } },
    screenshot: {
      present: true, byteLength: GOLDEN.byteLength, via: 'cdp', fallback: false,
      errors: [], settleStable: null,
    },
    ...overrides,
  };
}

test('final-form gate: clean native probe + matching golden + strict recall passes deterministically', () => {
  const a = evaluateFinalFormGate(baseInput());
  const b = evaluateFinalFormGate(baseInput());
  assert.equal(a.schema, FINAL_FORM_GATE_SCHEMA);
  assert.equal(a.schemaVersion, FINAL_FORM_GATE_SCHEMA_VERSION);
  assert.equal(a.pass, true, a.reasons.join('; '));
  assert.equal(a.ok, true);
  assert.equal(a.windowValid, false);
  assert.equal(a.perfClaim, false);
  assert.deepEqual(a.failedChecks, []);
  assert.deepEqual(a.reasons, []);
  assert.deepEqual(Object.keys(a.checks), [...FINAL_FORM_GATE_CHECK_IDS]);
  for (const id of FINAL_FORM_GATE_CHECK_IDS) {
    assert.equal(a.checks[id].pass, true, id);
    assert.equal(a.checks[id].status, 'evaluated');
  }
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(exitCodeForFinalFormGateReport(a), 0);
  assert.equal(barrel.evaluateFinalFormGate, evaluateFinalFormGate);
  assert.equal(barrel.runFinalFormGate, runFinalFormGate);
  assert.equal(barrel.exitCodeForFinalFormGateReport, exitCodeForFinalFormGateReport);
});

test('final-form gate: sample-runner report with mode webgl2 cross-checks and strict pixel defaults', () => {
  const input = baseInput({ sampleReport: sampleReport() });
  const r = evaluateFinalFormGate(input);
  assert.equal(r.pass, true, r.reasons.join('; '));
  assert.equal(r.mode, 'webgl2');
  assert.equal(r.gameId, 'brick-breaker');
  assert.deepEqual(r.thresholds, {
    maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0,
  });
  // Even 1 differing pixel fails default thresholds without relaxing.
  const changed = makePng(8, 8, [10, 20, 30, 255], (d) => { d[0] = 11; });
  const r2 = evaluateFinalFormGate(baseInput({ sampleReport: sampleReport(), screenshotBytes: changed }));
  assert.equal(r2.pass, false);
  assert.equal(r2.checks.pixel.pass, false);
});

test('final-form gate: canvas2d fallback, wrong mode, and conflicting mode sources fail closed', () => {
  const c2d = evaluateFinalFormGate(baseInput({ sampleReport: sampleReport({ mode: 'canvas2d', diagnostics: { present: true, mode: 'canvas2d', frameCount: 6, errorCount: 0, scripts: { failed: 0 } } }) }));
  assert.equal(c2d.pass, false);
  assert.equal(c2d.checks.mode.pass, false);
  assert.ok(c2d.checks.mode.reasons.some((r) => r.includes('canvas2d')));

  const mismatch = evaluateFinalFormGate(baseInput({ sampleReport: sampleReport({ mode: 'webgl2', diagnostics: { present: true, mode: 'webgl2-3d', frameCount: 6, errorCount: 0, scripts: { failed: 0 } } }) }));
  assert.equal(mismatch.pass, false);
  assert.ok(mismatch.checks.mode.reasons.some((r) => r.includes('conflicts with')));

  const legacyEngine = evaluateFinalFormGate(baseInput({ probe: validProbe({ diagnostics: validSnapshot({ engine: 'dom-bridge' }) }) }));
  assert.equal(legacyEngine.pass, false);
  assert.equal(legacyEngine.checks.mode.pass, false);

  const explicitExpect = evaluateFinalFormGate(baseInput({ modeExpect: 'webgl2' }));
  assert.equal(explicitExpect.pass, true, explicitExpect.reasons.join('; '));
});

test('final-form gate: missing golden bytes never skips pixel gate and ignores caller verdict claims', () => {
  const missing = evaluateFinalFormGate({ probe: validProbe(), expectedRuns: ['Score 10'] });
  assert.equal(missing.pass, false);
  assert.equal(missing.checks.pixel.pass, false);
  assert.ok(missing.checks.pixel.reasons.some((r) => r.includes('requires both')));

  const oneSide = evaluateFinalFormGate(baseInput({ screenshotBytes: undefined, goldenPng: GOLDEN }));
  assert.equal(oneSide.checks.pixel.pass, false);

  const partialBytes = evaluateFinalFormGate({ probe: validProbe(), goldenPng: new Uint8Array(0), screenshotBytes: new Uint8Array(0), expectedRuns: ['Score 10'] });
  assert.equal(partialBytes.checks.pixel.pass, false);

  // Corrupt PNG bytes fail closed rather than throwing.
  const garbage = evaluateFinalFormGate(baseInput({ screenshotBytes: new Uint8Array([1, 2, 3, 4]) }));
  assert.equal(garbage.pass, false);
  assert.equal(garbage.checks.pixel.pass, false);
  assert.doesNotThrow(() => JSON.stringify(garbage));
});

test('final-form gate: pixel thresholds reject unknown keys, prototype keys, and out-of-range values', () => {
  for (const bad of [
    { bogusLimit: 1 },
    JSON.parse('{"maxDiffPixels":0,"constructor":1}'),
    JSON.parse('{"maxDiffPixels":0,"__proto__":{"polluted":true}}'),
    { maxDiffRatio: 2 },
    { maxChannelDiff: 300 },
    { maxInkMass: 1.5 },
    { maxDiffPixels: 1.5 },
    { tolerance: 300 },
  ]) {
    const r = evaluateFinalFormGate(baseInput(), { pixelThresholds: bad });
    assert.equal(r.pass, false, JSON.stringify(bad));
    assert.equal(r.checks.config.pass, false);
    assert.equal(r.checks.pixel.pass, false);
  }
  assert.equal({}.polluted, undefined);
});

test('final-form gate: strict recall requires full coverage, zero missing, no occluded self-report', () => {
  const missingText = evaluateFinalFormGate(baseInput({
    probe: validProbe({ diagnostics: validSnapshot({ renderedRuns: [{ kind: 'box', rect: [0, 0, 4, 4], instanceIndex: 0 }] }) }),
  }));
  assert.equal(missingText.checks.recall.pass, false);

  const missingExpected = evaluateFinalFormGate({ probe: validProbe(), goldenPng: GOLDEN, screenshotBytes: GOLDEN });
  assert.equal(missingExpected.checks.recall.pass, false);

  const occluded = evaluateFinalFormGate(baseInput({
    probe: validProbe({
      diagnostics: validSnapshot({
        renderedRuns: [{ kind: 'text', rect: [4, 4, 40, 12], text: 'Score 10', instanceIndex: 0, occluded: false }],
      }),
    }),
  }));
  assert.equal(occluded.checks.recall.pass, false);

  const duplicateExpected = evaluateFinalFormGate(baseInput({ expectedRuns: ['Score 10', 'Score 10'] }));
  assert.equal(duplicateExpected.checks.recall.pass, false);
});

test('final-form gate: zero-DOM and single visible canvas enforcement rejects DOM UI and extra canvases', () => {
  const extraDom = evaluateFinalFormGate(baseInput({
    probe: validProbe({ visibleNonCanvasCount: 1, visibleNonCanvas: ['DIV#hud'] }),
  }));
  assert.equal(extraDom.pass, false);
  assert.equal(extraDom.checks['zero-dom'].pass, false);

  const twoVisible = evaluateFinalFormGate(baseInput({ probe: validProbe({ visibleCanvasCount: 2 }) }));
  assert.equal(twoVisible.checks['zero-dom'].pass, false);

  const wrongId = evaluateFinalFormGate(baseInput({ probe: validProbe({ canvasId: 'game-canvas' }) }));
  assert.equal(wrongId.checks['zero-dom'].pass, false);

  const domQuery = evaluateFinalFormGate(baseInput({ probe: validProbe({ queryLog: ['document.querySelector("#hud")'] }) }));
  assert.equal(domQuery.checks['zero-dom'].pass, false);

  // queryLog is not in sample-runner's shaped zeroDom.probe summary: fail closed.
  const fromSampleOnly = evaluateFinalFormGate({
    sampleReport: sampleReport(),
    goldenPng: GOLDEN,
    screenshotBytes: GOLDEN,
    expectedRuns: ['Score 10'],
  });
  assert.equal(fromSampleOnly.checks['zero-dom'].pass, false);
  assert.ok(fromSampleOnly.checks['zero-dom'].reasons.some((r) => r.includes('queryLog')));
});

test('final-form gate: screenshot fallback, stale byteLength, and inconsistent diagnostics fail closed', () => {
  const fallback = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ screenshot: { present: true, byteLength: GOLDEN.byteLength, via: 'canvas-toDataURL', fallback: true, errors: [] } }),
  }));
  assert.equal(fallback.pass, false);
  assert.equal(fallback.checks.sample.pass, false);

  const stale = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ screenshot: { present: true, byteLength: GOLDEN.byteLength + 5, via: 'cdp', fallback: false, errors: [] } }),
  }));
  assert.equal(stale.checks.sample.pass, false);

  const frameConflict = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ diagnostics: { present: true, mode: 'webgl2', frameCount: 99, errorCount: 0, scripts: { failed: 0 } } }),
  }));
  assert.equal(frameConflict.checks.diagnostics.pass, false);

  const allowFallbackAttempt = evaluateFinalFormGate(baseInput({ allowCanvasToDataUrl: true }));
  assert.equal(allowFallbackAttempt.checks.config.pass, false);
});

test('final-form gate: unknown input/option keys and non-plain input fail closed without throwing', () => {
  assert.equal(evaluateFinalFormGate({ ...baseInput(), bogusInputKey: 1 }).checks.config.pass, false);
  assert.equal(evaluateFinalFormGate(baseInput(), { bogusOptionKey: true }).checks.config.pass, false);
  assert.equal(evaluateFinalFormGate(baseInput(), { browserGateConfig: { unknownKey: 1 } }).checks.config.pass, false);
  assert.equal(evaluateFinalFormGate(null).pass, false);
  assert.equal(evaluateFinalFormGate('x').pass, false);
  assert.equal(evaluateFinalFormGate(new Proxy({}, { ownKeys() { throw new Error('boom'); } })).pass, false);

  const forged = {
    schema: FINAL_FORM_GATE_SCHEMA, pass: true, ok: true, failedChecks: [], reasons: [],
    checks: Object.fromEntries(FINAL_FORM_GATE_CHECK_IDS.map((id) => [id, { id, pass: true, status: 'evaluated', reasons: [] }])),
  };
  assert.equal(exitCodeForFinalFormGateReport(forged), 0);
  assert.equal(exitCodeForFinalFormGateReport({ ...forged, reasons: ['x'] }), 1);
  assert.equal(exitCodeForFinalFormGateReport({ ...forged, failedChecks: ['pixel'] }), 1);
  const flippedGate = structuredClone(forged);
  flippedGate.checks.pixel.reasons = ['hidden reason'];
  assert.equal(exitCodeForFinalFormGateReport(flippedGate), 1);
});

test('runFinalFormGate: hermetic injected driver passes end-to-end and fails on pixel mismatch', async () => {
  const probe = validProbe();
  const calls = [];
  const fakeRunBrowserGate = async (args) => {
    calls.push(args);
    assert.equal(args.config.strictConfig, true);
    assert.equal(args.config.requirePixelGate, true);
    assert.equal(args.config.requireRecall, true);
    return {
      schema: 'air-browser-gate/1',
      ok: true,
      gates: [
        { id: 'probe', pass: true, status: 'evaluated', reasons: [] },
        { id: 'zero-dom', pass: true, status: 'evaluated', reasons: [] },
        { id: 'diagnostics', pass: true, status: 'evaluated', reasons: [] },
        { id: 'render-runs', pass: true, status: 'evaluated', reasons: [] },
        { id: 'recall', pass: true, status: 'evaluated', reasons: [] },
        { id: 'pixel', pass: true, status: 'evaluated', reasons: [] },
        { id: 'frame-budget', pass: true, status: 'skipped', reasons: ['skipped'] },
        { id: 'console', pass: true, status: 'evaluated', reasons: [] },
      ],
      metrics: {},
      evidence: { diagnostics: probe.diagnostics },
    };
  };
  const fakeDriver = {
    evaluate: async () => probe,
    screenshotPng: async () => GOLDEN,
  };
  const okReport = await runFinalFormGate(
    { driver: fakeDriver, gameId: 'brick-breaker', goldenPng: GOLDEN, expectedRuns: ['Score 10'] },
    { runBrowserGateFn: fakeRunBrowserGate, screenshotBytesFn: async () => GOLDEN },
  );
  assert.equal(okReport.pass, true, okReport.reasons.join('; '));
  assert.equal(calls.length, 1);

  const changed = makePng(8, 8, [10, 20, 30, 255], (d) => { d[0] = 200; });
  const badReport = await runFinalFormGate(
    { driver: fakeDriver, goldenPng: GOLDEN, expectedRuns: ['Score 10'] },
    { runBrowserGateFn: fakeRunBrowserGate, screenshotBytesFn: async () => changed },
  );
  assert.equal(badReport.pass, false);
  assert.equal(badReport.checks.pixel.pass, false);

  // Default runBrowserGate path (over fake driver only, never Chrome) works too.
  const fullCanvas = { id: 'air-canvas', width: 8, height: 8, clientWidth: 8, clientHeight: 8, visible: true };
  const fullProbe = {
    ...probe,
    canvas: fullCanvas,
    canvases: [fullCanvas],
    canvasWidth: 8, canvasHeight: 8, canvasClientWidth: 8, canvasClientHeight: 8,
    diagnosticsPresent: true, diagnosticsSerializable: true, consoleErrorCount: 0,
  };
  const fullDriver = {
    evaluate: async () => fullProbe,
    screenshotPng: async () => GOLDEN,
    consoleMessages: async () => [],
    errors: async () => [],
  };
  const realPathReport = await runFinalFormGate({
    driver: fullDriver,
    goldenPng: GOLDEN,
    airBytes: GOLDEN,
    expectedRuns: ['Score 10'],
  });
  assert.equal(realPathReport.pass, true, realPathReport.reasons.join('; '));
});

test('final-form gate hygiene: module and test files use LF and no drive letters', () => {
  for (const rel of ['tools/air-gate/final-form-gate.mjs', 'test/air-gate/final-form-gate.test.mjs']) {
    const text = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF`);
    assert.equal(new RegExp('[A-Za-z]:[\\\\/]').test(text), false, `${rel} must not hardcode drive letters`);
  }
});
