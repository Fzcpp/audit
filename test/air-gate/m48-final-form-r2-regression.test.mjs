// M48 round-2 regression tests for review findings (P1-1, P1-2, P1-3, P2).
// Pure Node only: fake drivers and in-memory PNG bytes, never launches a browser.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  evaluateFinalFormGate,
  runFinalFormGate,
  exitCodeForFinalFormGateReport,
  FINAL_FORM_GATE_SCHEMA,
  FINAL_FORM_GATE_CHECK_IDS,
} from '../../tools/air-gate/final-form-gate.mjs';
import { runBrowserGate, BROWSER_GATE_IDS } from '../../tools/air-gate/browser-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function makePng(width = 16, height = 16, fill = [10, 20, 30, 255], mutate = null) {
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
      { kind: 'text', rect: [4, 4, 40, 12], text: 'A', instanceIndex: 0 },
      { kind: 'box', rect: [0, 0, 16, 16], instanceIndex: 1 },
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
  const canvas = { id: 'air-canvas', width: 16, height: 16, clientWidth: 16, clientHeight: 16, rectWidth: 16, rectHeight: 16, visible: true };
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvasVisible: true,
    canvas,
    canvases: [canvas],
    canvasWidth: 16,
    canvasHeight: 16,
    canvasClientWidth: 16,
    canvasClientHeight: 16,
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    queryLog: ['canvas.getContext("webgl2")', 'gl.drawArrays(gl.TRIANGLES, 0, 3)'],
    diagnosticsPresent: true,
    diagnosticsSerializable: true,
    consoleErrorCount: 0,
    frameSamples: [14, 14, 14],
    frameSamplesValid: true,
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
    expectedRuns: ['A'],
    ...overrides,
  };
}

function sampleReport(overrides = {}) {
  return {
    schema: 'air-sample-runner/1',
    pass: true,
    ok: true,
    gameId: 'boxhead',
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

async function cleanBrowserGateReport(extraConfig = {}) {
  return runBrowserGate({
    driver: {
      evaluate: async () => validProbe(),
      screenshotPng: async () => GOLDEN,
      consoleMessages: async () => [],
      errors: async () => [],
    },
    config: {
      goldenPng: GOLDEN,
      expectedRuns: ['A'],
      requireReady: true,
      requireRenderedRuns: true,
      requireZeroConsoleErrors: true,
      ...extraConfig,
    },
  });
}

function assertFailsClosed(report, checkId = null) {
  assert.equal(report.pass, false, `expected fail, got pass:true with reasons ${JSON.stringify(report.reasons)}`);
  assert.equal(report.ok, false);
  assert.equal(exitCodeForFinalFormGateReport(report), 1);
  assert.ok(report.failedChecks.length > 0);
  if (checkId) {
    assert.equal(report.checks[checkId].pass, false, `expected check ${checkId} to fail; reasons=${JSON.stringify(report.checks[checkId]?.reasons)}`);
    assert.ok(report.failedChecks.includes(checkId));
  }
  // A forged flip of top-level pass/reasons must never yield exit 0 while a sub-check failed.
  const forged = structuredClone(report);
  forged.pass = true;
  forged.ok = true;
  forged.failedChecks = [];
  forged.reasons = [];
  assert.equal(exitCodeForFinalFormGateReport(forged), 1);
}

// ---- P1-1: browserGateReport skipped / non-strict gates ----

test('M48 R2 P1-1: browserGateReport from runBrowserGate({config:{}}) with skipped pixel+recall is rejected', async () => {
  const skippedBrowser = await runBrowserGate({
    driver: {
      evaluate: async () => validProbe(),
      screenshotPng: async () => GOLDEN,
      consoleMessages: async () => [],
      errors: async () => [],
    },
    config: {},
  });
  assert.equal(skippedBrowser.gates.find((g) => g.id === 'pixel').status, 'skipped');
  assert.equal(skippedBrowser.gates.find((g) => g.id === 'recall').status, 'skipped');

  const r = evaluateFinalFormGate(baseInput({ browserGateReport: skippedBrowser }));
  assertFailsClosed(r, 'sample');
  assert.ok(r.checks.sample.reasons.some((x) => x.includes('pixel') && x.includes("skipped")));
  assert.ok(r.checks.sample.reasons.some((x) => x.includes('recall') && x.includes("skipped")));
});

test('M48 R2 P1-1: browserGateReport with status skipped on pixel, recall, probe or zero-dom fails closed', async () => {
  const clean = await cleanBrowserGateReport();
  assert.equal(clean.ok, true);

  for (const id of ['pixel', 'recall', 'probe', 'zero-dom', 'diagnostics', 'render-runs', 'console']) {
    const forged = structuredClone(clean);
    const gate = forged.gates.find((g) => g.id === id);
    gate.status = 'skipped';
    gate.reasons = [`${id} gate skipped`];
    assert.equal(forged.ok, true);
    const r = evaluateFinalFormGate(baseInput({ browserGateReport: forged }));
    assertFailsClosed(r, 'sample');
    assert.ok(r.checks.sample.reasons.some((x) => x.includes(id) && x.includes("skipped")));
  }
});

test('M48 R2 P1-1: browserGateReport unknown status, duplicate/missing gates, and non-evaluated empty-status pass', async () => {
  const clean = await cleanBrowserGateReport();
  assert.equal(evaluateFinalFormGate(baseInput({ browserGateReport: clean })).pass, true);

  const unknownStatus = structuredClone(clean);
  unknownStatus.gates.find((g) => g.id === 'recall').status = 'partial';
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: unknownStatus })), 'sample');

  const dupGate = structuredClone(clean);
  dupGate.gates.push({ ...dupGate.gates.find((g) => g.id === 'pixel') });
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: dupGate })), 'sample');

  const missingGate = structuredClone(clean);
  missingGate.gates = missingGate.gates.filter((g) => g.id !== 'recall');
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: missingGate })), 'sample');

  const extraGate = structuredClone(clean);
  extraGate.gates.push({ id: 'bogus', pass: true, status: 'evaluated', reasons: [] });
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: extraGate })), 'sample');

  // Undefined status on an evaluated clean gate is accepted per gate contract (legacy reports without status).
  const noStatus = structuredClone(clean);
  for (const g of noStatus.gates) {
    if (g.status === 'skipped') continue;
    delete g.status;
    assert.deepEqual(g.reasons, []);
  }
  assert.equal(evaluateFinalFormGate(baseInput({ browserGateReport: noStatus })).pass, true);
});

test('M48 R2 P1-1: runFinalFormGate forces strict pixel+recall execution via real runBrowserGate on fake driver', async () => {
  const driver = {
    evaluate: async () => validProbe(),
    screenshotPng: async () => GOLDEN,
    consoleMessages: async () => [],
    errors: async () => [],
  };
  const ok = await runFinalFormGate({ driver, goldenPng: GOLDEN, expectedRuns: ['A'] });
  assert.equal(ok.pass, true, ok.reasons.join('; '));
  assert.equal(exitCodeForFinalFormGateReport(ok), 0);

  // Missing golden fails closed instead of letting browser-gate skip pixel.
  const noGolden = await runFinalFormGate({ driver, expectedRuns: ['A'] });
  assert.equal(noGolden.pass, false);
  assert.equal(exitCodeForFinalFormGateReport(noGolden), 1);

  // Missing expectedRuns fails closed instead of letting browser-gate skip recall.
  const noExpected = await runFinalFormGate({ driver, goldenPng: GOLDEN });
  assert.equal(noExpected.pass, false);
  assert.equal(exitCodeForFinalFormGateReport(noExpected), 1);

  // Injected runBrowserGateFn returning a non-strict (skipped pixel) report is rejected too.
  const nonStrictFn = async () => runBrowserGate({ driver, config: {} });
  const injectedNonStrict = await runFinalFormGate(
    { driver, goldenPng: GOLDEN, expectedRuns: ['A'] },
    { runBrowserGateFn: nonStrictFn, screenshotBytesFn: async () => GOLDEN },
  );
  assert.equal(injectedNonStrict.pass, false);
  assert.equal(exitCodeForFinalFormGateReport(injectedNonStrict), 1);
});

// ---- P1-2: diagnostics snapshot conflicts ----

test('M48 R2 P1-2: conflicting input.diagnostics vs probe.diagnostics fails diagnostics closed (review repro)', () => {
  const probe = validProbe();
  probe.diagnostics.drawnBoxes = 1;
  const override = { ...probe.diagnostics, drawnBoxes: 999 };
  const r = evaluateFinalFormGate(baseInput({ probe, diagnostics: override }));
  assertFailsClosed(r, 'diagnostics');
  assert.ok(r.checks.diagnostics.reasons.some((x) => x.includes('input.diagnostics') && x.includes('probe.diagnostics')));
});

test('M48 R2 P1-2: conflicting browserGateReport.evidence.diagnostics fails closed even on valid browser report', async () => {
  const clean = await cleanBrowserGateReport();
  assert.equal(clean.ok, true);
  const forged = structuredClone(clean);
  forged.evidence.diagnostics = { ...forged.evidence.diagnostics, drawnBoxes: 999 };
  // Keep browser report gates passing (a stale or forged evidence attachment).
  const r = evaluateFinalFormGate(baseInput({ browserGateReport: forged }));
  assertFailsClosed(r, 'diagnostics');
  assert.ok(r.checks.diagnostics.reasons.some((x) => x.includes('browserGateReport.evidence.diagnostics')));
});

test('M48 R2 P1-2: sampleReport full diagnostics snapshot conflicts vs summary field conflicts both fail closed', async () => {
  // Full __audit snapshot placed in sampleReport.diagnostics
  const r1 = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ diagnostics: validSnapshot({ drawnBoxes: 777 }) }),
  }));
  assertFailsClosed(r1, 'diagnostics');

  // Equal full snapshots in all three slots agree and pass.
  const same = validSnapshot();
  const rSame = evaluateFinalFormGate(baseInput({
    diagnostics: structuredClone(same),
    probe: validProbe({ diagnostics: structuredClone(same) }),
    sampleReport: sampleReport({ diagnostics: structuredClone(same) }),
    browserGateReport: await cleanBrowserGateReport(),
  }));
  assert.equal(rSame.pass, true, rSame.reasons.join('; '));

  // Sample-runner shaped summary (present/mode/frameCount/errorCount) with no full snapshot key overlap conflict:
  const rSummaryOk = evaluateFinalFormGate(baseInput({ sampleReport: sampleReport() }));
  assert.equal(rSummaryOk.pass, true, rSummaryOk.reasons.join('; '));

  // Summary conflict on shared field (frameCount) fails.
  const rSummaryBad = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ diagnostics: { present: true, mode: 'webgl2', frameCount: 42, errorCount: 0, scripts: { failed: 0 } } }),
  }));
  assertFailsClosed(rSummaryBad, 'diagnostics');

  // Key insertion order must not cause false canonical JSON conflicts.
  const reordered = {};
  for (const k of Object.keys(same).reverse()) reordered[k] = same[k];
  const rOrder = evaluateFinalFormGate(baseInput({ diagnostics: reordered }));
  assert.equal(rOrder.pass, true, rOrder.reasons.join('; '));

  // Non-serializable snapshot (NaN / circular) fails closed without throwing.
  const circ = { ...same };
  circ.self = circ;
  assertFailsClosed(evaluateFinalFormGate(baseInput({ diagnostics: circ })));
});

test('M48 R2 P1-2: expectedRuns and renderedRuns/text evidence conflicts fail closed', async () => {
  // expectedRuns vs expected alias conflict
  assertFailsClosed(evaluateFinalFormGate(baseInput({ expected: ['B'] })), 'recall');
  assertFailsClosed(evaluateFinalFormGate(baseInput(), { expectedRuns: ['C'] }), 'recall');

  // expectedRuns vs browserGateReport.metrics.recall conflict (different expectedTotal)
  const clean = await cleanBrowserGateReport();
  const mismatchedExpected = evaluateFinalFormGate(baseInput({
    browserGateReport: clean,
    expectedRuns: ['A', 'B'], // recall will also miss 'B', and expectedTotal conflicts with metrics.recall.expectedTotal=1
  }));
  assertFailsClosed(mismatchedExpected, 'recall');

  // Even when recall still passes (e.g. relaxed thresholds) a metrics.recall mismatch cannot be masked.
  const mismatchForged = structuredClone(clean);
  mismatchForged.metrics.recall.recall = 0.5; // contradicts recomputed 1 and gate pass:true
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: mismatchForged })), 'recall');

  const mismatchRenderedCount = structuredClone(clean);
  mismatchRenderedCount.metrics.renderedRunCount = 99;
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: mismatchRenderedCount })), 'recall');

  // probe.renderedRuns vs diagnostics.renderedRuns conflict
  const conflictRuns = baseInput({
    probe: validProbe({
      renderedRuns: [{ kind: 'text', rect: [4, 4, 40, 12], text: 'A', instanceIndex: 0 }], // missing the box run
    }),
  });
  assertFailsClosed(evaluateFinalFormGate(conflictRuns), 'recall');

  // sampleReport text/renderedRuns evidence conflict
  const conflictSample = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ renderedRuns: [{ kind: 'text', text: 'OTHER' }] }),
  }));
  assertFailsClosed(conflictSample, 'recall');
  assertFailsClosed(conflictSample, 'sample');
});

// ---- P1-3: zeroDom.probe vs probe cross-checks ----

test('M48 R2 P1-3: conflicting sampleReport.zeroDom.probe vs probe fails zero-dom closed (review repro)', () => {
  const conflictingZeroDom = {
    pass: true,
    probe: {
      canvasCount: 2,
      visibleCanvasCount: 2,
      canvasId: 'other',
      canvasVisible: false,
      visibleNonCanvasCount: 3,
      visibleNonCanvas: ['DIV'],
      queryLog: ['document.querySelector("#x")'],
    },
    reasons: [],
  };
  const r = evaluateFinalFormGate(baseInput({
    probe: validProbe(),
    sampleReport: sampleReport({ zeroDom: conflictingZeroDom }),
  }));
  assertFailsClosed(r, 'zero-dom');
  assert.ok(r.checks['zero-dom'].reasons.some((x) => x.includes('conflict') && x.includes('zeroDom.probe')));

  // Even benign-looking conflicting field (queryLog differs) fails.
  const qConflict = sampleReport({
    zeroDom: {
      pass: true,
      probe: { canvasCount: 1, visibleCanvasCount: 1, canvasId: 'air-canvas', canvasVisible: true, visibleNonCanvasCount: 0, visibleNonCanvas: [], queryLog: [] },
    },
  });
  assertFailsClosed(evaluateFinalFormGate(baseInput({ sampleReport: qConflict })), 'zero-dom');
});

test('M48 R2 P1-3: zeroDom.pass === true with self-contradicting probe block fails even without top-level probe fields', () => {
  const selfContradicting = sampleReport({
    zeroDom: {
      pass: true,
      probe: {
        canvasCount: 2, visibleCanvasCount: 1, canvasId: 'air-canvas',
        canvasVisible: true, visibleNonCanvasCount: 2, visibleNonCanvas: ['DIV#hud'],
      },
    },
  });
  // Provide clean standalone probe for diagnostics, and use src.zeroDom override that disagrees with sampleReport.zeroDom.
  const r = evaluateFinalFormGate(baseInput({
    sampleReport: selfContradicting,
    zeroDom: { pass: true, probe: { canvasCount: 1, visibleCanvasCount: 1, canvasId: 'air-canvas', canvasVisible: true, visibleNonCanvasCount: 0, visibleNonCanvas: [] } },
  }));
  assertFailsClosed(r, 'zero-dom');

  // Standalone zeroDom block (no probe) whose own fields contradict pass:true also fails.
  const r2 = evaluateFinalFormGate(baseInput({
    zeroDom: { pass: true, canvasCount: 3, visibleCanvasCount: 1, canvasId: 'air-canvas', canvasVisible: true, visibleNonCanvasCount: 0, visibleNonCanvas: [], queryLog: [] },
  }));
  assertFailsClosed(r2, 'zero-dom');

  // zeroDom.pass === true with missing probe evidence fails closed.
  const r3 = evaluateFinalFormGate(baseInput({
    sampleReport: sampleReport({ zeroDom: { pass: true, reasons: [] } }),
  }));
  assertFailsClosed(r3, 'zero-dom');

  // Matching probe and zeroDom.probe fields pass cleanly (no false positive).
  const matching = sampleReport();
  matching.zeroDom.probe.queryLog = [...validProbe().queryLog];
  const ok = evaluateFinalFormGate(baseInput({ sampleReport: matching }));
  assert.equal(ok.pass, true, ok.reasons.join('; '));
});

test('M48 R2 P1-3: browserGateReport.evidence.zeroDom and metrics conflicts fail zero-dom closed', async () => {
  const clean = await cleanBrowserGateReport();
  assert.equal(clean.ok, true);

  const badEvidence = structuredClone(clean);
  badEvidence.evidence.zeroDom.canvasCount = 4;
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: badEvidence })), 'zero-dom');

  const badMetrics = structuredClone(clean);
  badMetrics.metrics.visibleCanvasCount = 3;
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: badMetrics })), 'zero-dom');
});

// ---- P2: browserGateConfig rejected in evaluateFinalFormGate, applied in runFinalFormGate ----

test('M48 R2 P2: evaluateFinalFormGate rejects browserGateConfig on input or options (no silent ignore)', () => {
  const optCfg = evaluateFinalFormGate(baseInput(), { browserGateConfig: { pixelThresholds: { maxDiffPixels: 1000 }, requireReady: false } });
  assertFailsClosed(optCfg, 'config');
  assert.ok(optCfg.checks.config.reasons.some((x) => x.includes('browserGateConfig is only supported by runFinalFormGate')));

  const inputCfg = evaluateFinalFormGate(baseInput({ browserGateConfig: { pixelThresholds: { maxDiffPixels: 1000 } } }));
  assertFailsClosed(inputCfg, 'config');

  const emptyCfg = evaluateFinalFormGate(baseInput(), { browserGateConfig: {} });
  assertFailsClosed(emptyCfg, 'config');
});

test('M48 R2 P2: runFinalFormGate honors browserGateConfig and rejects unknown keys before running browser gate', async () => {
  const probe = validProbe({ diagnostics: validSnapshot({ ready: false }) });
  const driver = {
    evaluate: async () => probe,
    screenshotPng: async () => GOLDEN,
    consoleMessages: async () => [],
    errors: async () => [],
  };
  // runFinalFormGate always forces requireReady: true even if browserGateConfig says false.
  const forcedReady = await runFinalFormGate({
    driver,
    goldenPng: GOLDEN,
    expectedRuns: ['A'],
    browserGateConfig: { requireReady: false },
  });
  assert.equal(forcedReady.pass, false);

  let calls = 0;
  const countingFn = async (args) => { calls += 1; return cleanBrowserGateReport(); };
  const unknownCfg = await runFinalFormGate(
    { driver, goldenPng: GOLDEN, expectedRuns: ['A'], browserGateConfig: { totallyUnknownOpt: 1 } },
    { runBrowserGateFn: countingFn },
  );
  assert.equal(unknownCfg.pass, false);
  assert.equal(calls, 0, 'invalid browserGateConfig must fail before invoking runBrowserGateFn');

  // browserGateConfig.pixelThresholds flows to BOTH runBrowserGate and evaluateFinalFormGate.
  const cleanDriver = { ...driver, evaluate: async () => validProbe() };
  const changed = makePng(16, 16, [10, 20, 30, 255], (d) => { d[0] = 11; });
  const withThresholds = await runFinalFormGate(
    {
      driver: { ...cleanDriver, screenshotPng: async () => changed },
      goldenPng: GOLDEN,
      expectedRuns: ['A'],
      thresholds: { maxHotspotTiles: 1 },
      browserGateConfig: { pixelThresholds: { maxDiffPixels: 1, maxDiffRatio: 0.01, maxChannelDiff: 5, maxInkMass: 0.01 } },
    },
  );
  assert.equal(withThresholds.pass, true, withThresholds.reasons.join('; '));
  assert.equal(withThresholds.thresholds.maxDiffPixels, 1);
  assert.equal(withThresholds.checks.pixel.stats.hotspotTiles, 1);
});

// ---- P2: maxHotspotTiles enforced in pixel check ----

test('M48 R2 P2: maxHotspotTiles is validated and enforced in pixel check', () => {
  // Two separated single-pixel diffs on a 256x256 canvas fall in 2 different 128x128 tiles.
  const bigGolden = makePng(256, 256, [0, 0, 0, 255]);
  const bigAir = makePng(256, 256, [0, 0, 0, 255], (d) => {
    d[0] = 200; // pixel (0,0) -> tile 0
    const p2 = (0 * 256 + 200) * 4; // pixel (200,0) -> tile col 1
    d[p2] = 200;
  });

  // Loosen per-pixel budgets so diff stats alone pass, isolate maxHotspotTiles.
  const loosePixel = { maxDiffPixels: 10, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1 };

  const allowed2 = evaluateFinalFormGate(baseInput({ goldenPng: bigGolden, screenshotBytes: bigAir, thresholds: { ...loosePixel, maxHotspotTiles: 2 } }));
  assert.equal(allowed2.pass, true, allowed2.reasons.join('; '));
  assert.equal(allowed2.checks.pixel.stats.hotspotTiles, 2);
  assert.equal(allowed2.thresholds.maxHotspotTiles, 2);

  const limit1 = evaluateFinalFormGate(baseInput({ goldenPng: bigGolden, screenshotBytes: bigAir, thresholds: { ...loosePixel, maxHotspotTiles: 1 } }));
  assertFailsClosed(limit1, 'pixel');
  assert.ok(limit1.checks.pixel.reasons.some((x) => x.includes('hotspot tiles 2 exceeds maxHotspotTiles 1')));

  // Explicit maxHotspotTiles: 0 with default diff thresholds still enforced (and non-zero diff fails anyway).
  const zeroHotspot = evaluateFinalFormGate(baseInput({ goldenPng: bigGolden, screenshotBytes: bigAir, thresholds: { ...loosePixel, maxHotspotTiles: 0 } }));
  assertFailsClosed(zeroHotspot, 'pixel');

  // Invalid maxHotspotTiles values fail config + pixel closed.
  for (const bad of [-1, 1.5, '0', NaN, Infinity]) {
    const r = evaluateFinalFormGate(baseInput(), { thresholds: { maxHotspotTiles: bad } });
    assertFailsClosed(r, 'config');
    assertFailsClosed(r, 'pixel');
  }

  // pixelThresholds and thresholds conflicting values resolve deterministically (later source wins, both echoed & enforced).
  const explicitMax = evaluateFinalFormGate(baseInput({ goldenPng: bigGolden, screenshotBytes: bigAir }), {
    thresholds: { ...loosePixel, maxHotspotTiles: 5 },
    pixelThresholds: { maxHotspotTiles: 1 },
  });
  assertFailsClosed(explicitMax, 'pixel');
});

test('M48 R2 P2: pixel check rejects forged pixel metrics in browserGateReport and unknown tileSize', async () => {
  const clean = await cleanBrowserGateReport();
  const cleanEval = evaluateFinalFormGate(baseInput({ browserGateReport: clean }));
  assert.equal(cleanEval.pass, true, cleanEval.reasons.join('; '));

  const forgedPixel = structuredClone(clean);
  forgedPixel.metrics.pixel.diffPixels = 50; // disagrees with byte-recomputed diffPixels 0
  assertFailsClosed(evaluateFinalFormGate(baseInput({ browserGateReport: forgedPixel })), 'pixel');

  assertFailsClosed(evaluateFinalFormGate(baseInput(), { tileSize: 0 }), 'pixel');
});

// ---- hygiene ----

test('M48 R2 hygiene: modified module and test files use LF and no drive letters', () => {
  for (const rel of [
    'tools/air-gate/final-form-gate.mjs',
    'tools/air-visual-diff/suite-gate.mjs',
    'test/air-gate/m48-final-form-r2-regression.test.mjs',
  ]) {
    const text = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF`);
    assert.equal(new RegExp('[A-Za-z]:[\\\\/]').test(text), false, `${rel} must not hardcode drive letters`);
  }
  assert.deepEqual(FINAL_FORM_GATE_CHECK_IDS, [
    'config', 'sample', 'zero-dom', 'mode', 'diagnostics', 'render-runs', 'recall', 'pixel',
  ]);
  assert.equal(BROWSER_GATE_IDS.length, 8);
  assert.equal(typeof FINAL_FORM_GATE_SCHEMA, 'string');
});
