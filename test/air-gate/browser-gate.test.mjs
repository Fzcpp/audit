import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
  runBrowserGate,
  exitCodeForReport,
  assertBrowserGate,
  createDriverFromAdapter,
  buildBrowserProbeScript,
  collectAirBrowserEvidenceInPage,
  inspectSerializable,
  summarizeFrameSamples,
  BrowserGateError,
  BROWSER_GATE_SCHEMA,
  BROWSER_GATE_IDS,
  SCREEN_CANVAS_ID,
} from '../../tools/air-gate/browser-gate.mjs';
import * as barrel from '../../tools/air-gate/index.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function makeRgbaPng(width, height, fill, mutate) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  if (mutate) mutate(data, width, height);
  return encodePng({ width, height, data });
}

const GOLDEN_PNG = makeRgbaPng(16, 16, [30, 60, 90, 255], (_data, _w, _h) => {});
const GOLDEN_CONFIG = {
  goldenPng: GOLDEN_PNG,
  pixelThresholds: { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0 },
};

function validSnapshot(overrides = {}) {
  return {
    engine: 'air-native',
    ready: true,
    frameCount: 5,
    layoutCount: 1,
    drawnBoxes: 1,
    drawnTextRuns: 1,
    drawnGlyphs: 2,
    drawCalls: 2,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: [
      { kind: 'text', rect: [10, 10, 40, 12], text: 'Score 10', instanceIndex: 0 },
      { kind: 'box', rect: [0, 0, 20, 20], instanceIndex: 1 },
    ],
    lastFrame: {
      frameMs: 15.5,
      layoutMs: null,
      buildMs: 1.2,
      uploadMs: null,
      drawMs: 2.5,
      instanceCount: 2,
      drawCalls: 2,
      textureUploads: 0,
    },
    timing: { bootPrewarmMs: 8, mountMs: 14, firstFrameMs: null },
    ...overrides,
  };
}

function validProbe(overrides = {}) {
  const diagnostics = overrides.diagnostics !== undefined ? overrides.diagnostics : validSnapshot();
  const canvasInfo = {
    id: 'air-canvas',
    width: 800,
    height: 600,
    clientWidth: 800,
    clientHeight: 600,
    rectWidth: 800,
    rectHeight: 600,
    visible: true,
    ...(overrides.canvas && typeof overrides.canvas === 'object' ? overrides.canvas : {}),
  };
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvas: canvasInfo,
    canvases: [canvasInfo],
    canvasWidth: 800,
    canvasHeight: 600,
    canvasClientWidth: 800,
    canvasClientHeight: 600,
    canvasRectWidth: 800,
    canvasRectHeight: 600,
    canvasVisible: true,
    visibleNonCanvas: [],
    visibleNonCanvasCount: 0,
    queryLog: [],
    queryLogSource: 'globalThis.__domQueryLog',
    diagnosticsPresent: diagnostics !== null && diagnostics !== undefined,
    diagnosticsSerializable: true,
    diagnostics,
    frameSamples: [14.2, 15.1, 15.6, 16.0, 15.8, 16.2, 14.9, 15.3],
    frameSamplesValid: true,
    consoleErrorCount: 0,
    ...overrides,
  };
}

function gateById(report, id) {
  const found = report.gates.find((g) => g.id === id);
  assert.ok(found, `expected gate ${id} in ${report.gates.map((g) => g.id).join(',')}`);
  return found;
}

function createFakeDriver(options = {}) {
  const state = {
    probe: validProbe(),
    png: GOLDEN_PNG,
    consoleMessages: [],
    errors: [],
    closed: false,
    evaluateArgs: [],
    rawReturn: false,
    jsonStringReturn: false,
    ...options,
  };
  const driver = {
    evaluateCalls: [],
    async evaluate(arg) {
      state.evaluateArgs.push(arg);
      if (state.evaluateImpl) return state.evaluateImpl(arg);
      let result = typeof state.probe === 'function' ? state.probe() : state.probe;
      if (state.jsonStringReturn) result = JSON.stringify(result);
      return result;
    },
    async screenshotPng() {
      state.screenshotCalls = (state.screenshotCalls || 0) + 1;
      if (state.screenshotImpl) return state.screenshotImpl();
      return state.png;
    },
    consoleMessages() {
      return state.consoleMessages;
    },
    errors() {
      return state.errors;
    },
    close() {
      state.closed = true;
    },
  };
  if (options.omitConsoleChannels) {
    delete driver.consoleMessages;
    delete driver.errors;
  }
  if (options.omitScreenshot) {
    delete driver.screenshotPng;
  }
  return { driver, state };
}

function fullConfig(extra = {}) {
  return {
    ...GOLDEN_CONFIG,
    expectedRuns: ['Score 10'],
    frameBudget: { maxP99Ms: 20, maxMeanMs: 18, maxFrameMs: 25, minSamples: 4 },
    requireZeroConsoleErrors: true,
    ...extra,
  };
}

// ---- positive cases ----

test('browser-gate: full positive pass with golden, recall, frame budget and console gates', async () => {
  const { driver } = createFakeDriver();
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.schema, BROWSER_GATE_SCHEMA);
  assert.equal(report.ok, true);
  assert.deepEqual(report.gates.map((g) => g.id), [...BROWSER_GATE_IDS]);
  for (const gate of report.gates) {
    assert.equal(gate.pass, true, `${gate.id}: ${gate.reasons.join('; ')}`);
    assert.equal(gate.status, 'evaluated');
    assert.deepEqual(gate.reasons, []);
  }
  assert.equal(exitCodeForReport(report), 0);
  assert.equal(assertBrowserGate(report), report);
  assert.equal(report.metrics.pixel.diffPixels, 0);
  assert.equal(report.metrics.recall.recall, 1);
  assert.equal(report.metrics.frames.count, 8);
  assert.equal(report.evidence.screenshot.ok, true);
  assert.equal(report.evidence.zeroDom.canvasCount, 1);
});

test('browser-gate: minimal driver (evaluate + screenshotPng only) passes with explicit skipped optional gates', async () => {
  const { driver } = createFakeDriver();
  const minimalDriver = { evaluate: driver.evaluate };
  const report = await runBrowserGate({ driver: minimalDriver });
  assert.equal(report.ok, true);
  assert.equal(exitCodeForReport(report), 0);
  for (const id of ['recall', 'pixel', 'frame-budget']) {
    const gate = gateById(report, id);
    assert.equal(gate.pass, true);
    assert.equal(gate.status, 'skipped');
    assert.ok(gate.reasons.some((r) => r.includes('skipped')));
  }
  assert.equal(gateById(report, 'console').pass, true);
  assert.equal(gateById(report, 'zero-dom').pass, true);
  assert.equal(gateById(report, 'diagnostics').pass, true);
  assert.equal(gateById(report, 'render-runs').pass, true);
});

test('browser-gate: explicit requireZeroConsoleErrors=true fails closed when console error channel is absent', async () => {
  const noCounterProbe = validProbe();
  delete noCounterProbe.consoleErrorCount;
  const { driver: bareDriver } = createFakeDriver({
    probe: noCounterProbe,
    omitConsoleChannels: true,
  });

  const unmeasured = await runBrowserGate({ driver: bareDriver, config: { requireZeroConsoleErrors: true } });
  assert.equal(unmeasured.ok, false);
  assert.equal(gateById(unmeasured, 'console').pass, false);
  assert.equal(exitCodeForReport(unmeasured), 1);

  const allowedExplicitFalse = await runBrowserGate({
    driver: bareDriver,
    config: { requireZeroConsoleErrors: false, maxConsoleErrors: 0 },
  });
  assert.equal(allowedExplicitFalse.ok, true, JSON.stringify(gateById(allowedExplicitFalse, 'console')));
});

// ---- zero-DOM mutations ----

test('browser-gate: visible non-canvas UI element fails zero-dom gate and exitCode/assertBrowserGate fail closed', async () => {
  const { driver, state } = createFakeDriver();
  state.probe = validProbe({
    visibleNonCanvas: ['DIV#hud'],
    visibleNonCanvasCount: 1,
  });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.ok(gateById(report, 'zero-dom').reasons.some((r) => r.includes('non-canvas')));
  assert.equal(exitCodeForReport(report), 1);
  assert.throws(() => assertBrowserGate(report), BrowserGateError);
});

test('browser-gate: canvasCount 0 or >1 fails zero-dom gate', async () => {
  for (const canvasCount of [0, 2, 3]) {
    const { driver, state } = createFakeDriver();
    state.probe = validProbe({ canvasCount });
    const report = await runBrowserGate({ driver, config: fullConfig() });
    assert.equal(report.ok, false, `canvasCount=${canvasCount} should fail`);
    assert.equal(gateById(report, 'zero-dom').pass, false);
    assert.equal(exitCodeForReport(report), 1);
  }
});

test('browser-gate: visibleNonCanvasCount nonzero with empty descriptor list still fails zero-dom (conflict)', async () => {
  const { driver, state } = createFakeDriver();
  state.probe = validProbe({ visibleNonCanvas: [], visibleNonCanvasCount: 2 });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
});

test('browser-gate: forbidden DOM queryLog entries fail zero-dom gate', async () => {
  const { driver, state } = createFakeDriver();
  state.probe = validProbe({ queryLog: ['canvas.getContext("webgl2")', 'document.querySelector(".hud")'] });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.ok(gateById(report, 'zero-dom').reasons.some((r) => r.includes('forbidden DOM query')));
});

test('browser-gate: screen canvas with wrong id or hidden canvas fails zero-dom policy', async () => {
  const wrongId = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ canvasId: 'other-canvas' }) }).driver,
    config: fullConfig(),
  });
  assert.equal(wrongId.ok, false);
  assert.equal(gateById(wrongId, 'zero-dom').pass, false);

  const hiddenCanvas = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ canvasVisible: false, visibleCanvasCount: 0 }) }).driver,
    config: fullConfig(),
  });
  assert.equal(hiddenCanvas.ok, false);
  assert.equal(gateById(hiddenCanvas, 'zero-dom').pass, false);

  const hiddenFlagOnly = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ canvasVisible: false, visibleCanvasCount: 1 }) }).driver,
    config: fullConfig(),
  });
  assert.equal(hiddenFlagOnly.ok, false);
  assert.equal(gateById(hiddenFlagOnly, 'zero-dom').pass, false);
});

test('browser-gate: missing queryLog fails zero-dom closed while explicit [] passes', async () => {
  const missing = validProbe();
  delete missing.queryLog;
  const report = await runBrowserGate({ driver: createFakeDriver({ probe: missing }).driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.ok(gateById(report, 'zero-dom').reasons.some((r) => r.includes('queryLog')));

  const explicitEmpty = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ queryLog: [] }) }).driver,
    config: fullConfig(),
  });
  assert.equal(gateById(explicitEmpty, 'zero-dom').pass, true, gateById(explicitEmpty, 'zero-dom').reasons.join('; '));
  assert.equal(explicitEmpty.ok, true);

  const nestedWithLog = validProbe();
  nestedWithLog.zeroDom = { canvasCount: 1, visibleNonCanvas: [], queryLog: [] };
  const nestedReport = await runBrowserGate({ driver: createFakeDriver({ probe: nestedWithLog }).driver, config: fullConfig() });
  assert.equal(gateById(nestedReport, 'zero-dom').pass, true, gateById(nestedReport, 'zero-dom').reasons.join('; '));

  const nestedNullLog = validProbe();
  nestedNullLog.zeroDom = { queryLog: null };
  const nestedFail = await runBrowserGate({ driver: createFakeDriver({ probe: nestedNullLog }).driver, config: fullConfig() });
  assert.equal(gateById(nestedFail, 'zero-dom').pass, false);
  assert.equal(nestedFail.ok, false);
});

test('browser-gate: missing or non-positive canvas visibility and size fields fail zero-dom closed', async () => {
  const topLevelMissing = [
    'canvasVisible',
    'visibleCanvasCount',
    'canvas',
    'canvases',
    'canvasWidth',
    'canvasHeight',
    'canvasClientWidth',
    'canvasClientHeight',
  ];
  for (const field of topLevelMissing) {
    const p = validProbe();
    delete p[field];
    const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config: fullConfig() });
    assert.equal(report.ok, false, `deleting ${field} must fail report`);
    assert.equal(gateById(report, 'zero-dom').pass, false, `deleting ${field} must fail zero-dom`);
    assert.equal(exitCodeForReport(report), 1);
  }

  const topByCanvasField = {
    width: 'canvasWidth',
    height: 'canvasHeight',
    clientWidth: 'canvasClientWidth',
    clientHeight: 'canvasClientHeight',
  };
  for (const field of ['clientWidth', 'clientHeight', 'width', 'height']) {
    for (const bad of [undefined, 0, -1, NaN, '800']) {
      const p = validProbe();
      p.canvas = { ...p.canvas };
      if (bad !== undefined) p.canvas[field] = bad;
      else delete p.canvas[field];
      if (topByCanvasField[field]) p[topByCanvasField[field]] = bad === undefined ? 800 : bad;
      const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config: fullConfig() });
      assert.equal(gateById(report, 'zero-dom').pass, false, `canvas.${field}=${String(bad)} (top intact) must fail zero-dom`);
      assert.equal(report.ok, false);
    }
  }

  for (const visOverride of [{ canvasVisible: undefined }, { visibleCanvasCount: 0 }, { visibleCanvasCount: '1' }]) {
    const report = await runBrowserGate({ driver: createFakeDriver({ probe: validProbe(visOverride) }).driver, config: fullConfig() });
    assert.equal(gateById(report, 'zero-dom').pass, false);
  }

  const nestedVisibleFalse = validProbe({
    canvas: { id: 'air-canvas', width: 800, height: 600, clientWidth: 800, clientHeight: 600, visible: false },
  });
  const nestedVisReport = await runBrowserGate({ driver: createFakeDriver({ probe: nestedVisibleFalse }).driver, config: fullConfig() });
  assert.equal(gateById(nestedVisReport, 'zero-dom').pass, false);
});

// ---- round-1 review regressions (round 2 rework) ----

test('browser-gate: negative, fractional or non-finite consoleErrorCount fails console closed and never offsets driver errors', async () => {
  for (const bad of [-1, -50, -10, 1.5, NaN, Infinity, -Infinity, '3', true, {}, []]) {
    const { driver } = createFakeDriver({ probe: validProbe({ consoleErrorCount: bad }) });
    const report = await runBrowserGate({ driver, config: fullConfig() });
    assert.equal(report.ok, false, `consoleErrorCount=${String(bad)} must fail report`);
    assert.equal(gateById(report, 'console').pass, false, `consoleErrorCount=${String(bad)} must fail console gate`);
    assert.ok(gateById(report, 'console').reasons.some((r) => r.includes('consoleErrorCount')));
    assert.equal(exitCodeForReport(report), 1);

    const defaultPolicy = await runBrowserGate({ driver: createFakeDriver({ probe: validProbe({ consoleErrorCount: bad }) }).driver });
    assert.equal(defaultPolicy.ok, false);
    assert.equal(gateById(defaultPolicy, 'console').pass, false);

    const relaxedPolicy = await runBrowserGate({
      driver: createFakeDriver({ probe: validProbe({ consoleErrorCount: bad }) }).driver,
      config: { requireZeroConsoleErrors: false, maxConsoleErrors: 100 },
    });
    assert.equal(relaxedPolicy.ok, false, `relaxed policy must still reject invalid consoleErrorCount=${String(bad)}`);
    assert.equal(gateById(relaxedPolicy, 'console').pass, false);
  }

  const offsetDriver = {
    evaluate: async () => validProbe({ consoleErrorCount: -10 }),
    consoleMessages: () => [{ type: 'error', text: 'boom 1' }, { type: 'error', text: 'boom 2' }],
    errors: () => [],
  };
  for (const config of [fullConfig({ requireZeroConsoleErrors: true }), { requireZeroConsoleErrors: true }, { requireZeroConsoleErrors: false, maxConsoleErrors: 100 }]) {
    const report = await runBrowserGate({ driver: offsetDriver, config });
    assert.equal(report.ok, false, 'negative in-page count must never cancel driver console errors');
    assert.equal(gateById(report, 'console').pass, false);
    assert.equal(gateById(report, 'console').reasons.some((r) => r.includes('consoleErrorCount')), true);
    assert.equal(report.metrics.inPageConsoleErrors, null);
    assert.equal(exitCodeForReport(report), 1);
  }

  const nestedNegative = validProbe({ zeroDom: { consoleErrorCount: -5 } });
  const nestedReport = await runBrowserGate({ driver: createFakeDriver({ probe: nestedNegative }).driver, config: fullConfig() });
  assert.equal(nestedReport.ok, false);
  assert.equal(gateById(nestedReport, 'console').pass, false);
});

test('browser-gate: canvas id must be air-canvas and consistent across canvasId, canvas.id and every canvases[i].id', async () => {
  const mutations = [
    ['top canvasId empty', (p) => { p.canvasId = ''; }],
    ['top canvasId wrong', (p) => { p.canvasId = 'wrong-canvas'; }],
    ['top canvasId deleted', (p) => { delete p.canvasId; }],
    ['top canvasId undefined own prop', (p) => { p.canvasId = undefined; }],
    ['canvas.id empty with top canvasId intact', (p) => { p.canvas = { ...p.canvas, id: '' }; }],
    ['canvas.id wrong with top canvasId intact', (p) => { p.canvas = { ...p.canvas, id: 'wrong-canvas' }; }],
    ['canvas.id deleted with top canvasId intact', (p) => { p.canvas = { ...p.canvas }; delete p.canvas.id; }],
    ['canvas.id and canvases[0].id wrong while top canvasId stays air-canvas', (p) => {
      p.canvas = { ...p.canvas, id: 'wrong-canvas' };
      p.canvases = [{ ...p.canvases[0], id: 'wrong-canvas' }];
    }],
    ['canvases[0].id empty while probe.canvas.id stays air-canvas', (p) => { p.canvases = [{ ...p.canvases[0], id: '' }]; }],
    ['nested zeroDom.canvasId empty overriding valid top', (p) => { p.zeroDom = { canvasId: '' }; }],
    ['nested zeroDom.canvasId wrong overriding valid top', (p) => { p.zeroDom = { canvasId: 'other-canvas' }; }],
    ['nested zeroDom.canvas.id empty overriding valid nested-less canvas', (p) => { p.zeroDom = { canvas: { ...p.canvas, id: '' } }; }],
  ];
  for (const [label, mutate] of mutations) {
    for (const config of [fullConfig(), fullConfig({ requireCanvasId: false }), {}]) {
      const p = validProbe();
      mutate(p);
      const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config });
      assert.equal(report.ok, false, `${label} (config.requireCanvasId=${String(config.requireCanvasId)}) must fail report`);
      assert.equal(gateById(report, 'zero-dom').pass, false, `${label} must fail zero-dom`);
      assert.equal(exitCodeForReport(report), 1);
    }
  }
});

test('browser-gate: id-less or wrong-id canvas fails end-to-end through buildBrowserProbeScript in vm and runBrowserGate', async () => {
  for (const canvasProps of [{ id: '' }, { id: 'wrong-canvas' }]) {
    const page = makeFakeDomPage({ canvasProps });
    const probe = vm.runInNewContext(buildBrowserProbeScript(), page.sandbox);
    assert.equal(probe.canvasId, canvasProps.id);
    assert.equal(probe.canvas.id, canvasProps.id);
    assert.equal(probe.canvases[0].id, canvasProps.id);

    const { driver, state } = createFakeDriver();
    state.evaluateImpl = (scriptArg) => vm.runInNewContext(String(scriptArg), page.sandbox);
    const report = await runBrowserGate({ driver, config: fullConfig() });
    assert.equal(report.ok, false, `canvasProps ${JSON.stringify(canvasProps)} must fail report`);
    assert.equal(gateById(report, 'zero-dom').pass, false);
    assert.equal(exitCodeForReport(report), 1);
  }

  const page = makeFakeDomPage();
  delete page.canvas.id;
  const probeNoId = vm.runInNewContext(buildBrowserProbeScript(), page.sandbox);
  assert.equal(probeNoId.canvasId, '');
  assert.equal(probeNoId.canvases[0].id, '');
  const report = await runBrowserGate({ driver: createFakeDriver({ probe: probeNoId }).driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.equal(exitCodeForReport(report), 1);
});

test('browser-gate: nested probe.canvas fields are required and consistent even when top-level fields and canvases[0] are intact', async () => {
  const requiredFields = ['id', 'width', 'height', 'clientWidth', 'clientHeight', 'visible'];
  for (const field of requiredFields) {
    const pDel = validProbe();
    pDel.canvas = { ...pDel.canvas };
    delete pDel.canvas[field];
    const delReport = await runBrowserGate({ driver: createFakeDriver({ probe: pDel }).driver, config: fullConfig() });
    assert.equal(delReport.ok, false, `deleting probe.canvas.${field} alone must fail report`);
    assert.equal(gateById(delReport, 'zero-dom').pass, false, `deleting probe.canvas.${field} alone must fail zero-dom`);
    assert.equal(exitCodeForReport(delReport), 1);

    const pUndef = validProbe();
    pUndef.canvas = { ...pUndef.canvas, [field]: undefined };
    assert.equal(inspectSerializable(pUndef).ok, false, `explicit own undefined probe.canvas.${field} fails serializability`);
    const undefReport = await runBrowserGate({ driver: createFakeDriver({ probe: pUndef }).driver, config: fullConfig() });
    assert.equal(undefReport.ok, false);
    assert.equal(gateById(undefReport, 'zero-dom').pass, false);

    const badValues = field === 'visible'
      ? [false, 0, 'true', null]
      : (field === 'id' ? ['', 'wrong'] : [0, -5, '800', null, false]);
    for (const bad of badValues) {
      const p = validProbe();
      p.canvas = { ...p.canvas, [field]: bad };
      const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config: fullConfig() });
      assert.equal(report.ok, false, `probe.canvas.${field}=${String(bad)} alone must fail report`);
      assert.equal(gateById(report, 'zero-dom').pass, false, `probe.canvas.${field}=${String(bad)} alone must fail zero-dom`);
    }
  }
});

test('browser-gate: canvases entries must be plain canvas objects validated like primary (catches firstCanvasObj.visible and canvases[i] mutations)', async () => {
  for (const badEntry of [null, 'canvas', 42, [], true]) {
    const p = validProbe();
    p.canvases = [badEntry];
    const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config: fullConfig() });
    assert.equal(report.ok, false, `canvases=[${JSON.stringify(badEntry)}] must fail report`);
    assert.equal(gateById(report, 'zero-dom').pass, false, `canvases=[${JSON.stringify(badEntry)}] must fail zero-dom`);
    assert.ok(gateById(report, 'zero-dom').reasons.some((r) => r.includes('canvases[0]')));
    assert.equal(exitCodeForReport(report), 1);
  }

  for (const field of ['id', 'width', 'height', 'clientWidth', 'clientHeight', 'visible']) {
    const pDel = validProbe();
    pDel.canvases = [{ ...pDel.canvases[0] }];
    delete pDel.canvases[0][field];
    const delReport = await runBrowserGate({ driver: createFakeDriver({ probe: pDel }).driver, config: fullConfig() });
    assert.equal(delReport.ok, false, `deleting canvases[0].${field} alone must fail report`);
    assert.equal(gateById(delReport, 'zero-dom').pass, false);
  }

  for (const [field, bad] of [['visible', false], ['visible', undefined], ['clientWidth', 0], ['clientHeight', 0], ['width', -1], ['height', 0], ['id', 'other']]) {
    const p = validProbe();
    p.canvases = [{ ...p.canvases[0], [field]: bad }];
    const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config: fullConfig() });
    assert.equal(report.ok, false, `canvases[0].${field}=${String(bad)} must fail report`);
    assert.equal(gateById(report, 'zero-dom').pass, false);
  }
});

test('browser-gate: nested zeroDom cannot mask missing top-level queryLog or override conflicting top-level evidence', async () => {
  const maskedQueryLog = validProbe({ zeroDom: { queryLog: [] } });
  delete maskedQueryLog.queryLog;
  const maskedReport = await runBrowserGate({ driver: createFakeDriver({ probe: maskedQueryLog }).driver, config: fullConfig() });
  assert.equal(maskedReport.ok, false);
  assert.equal(gateById(maskedReport, 'zero-dom').pass, false);
  assert.ok(gateById(maskedReport, 'zero-dom').reasons.some((r) => r.includes('queryLog')));
  assert.equal(exitCodeForReport(maskedReport), 1);

  for (const field of ['visibleNonCanvas', 'canvasId', 'canvas', 'canvases', 'canvasClientWidth']) {
    const p = validProbe({ zeroDom: { [field]: pValueForMask(field) } });
    delete p[field];
    const report = await runBrowserGate({ driver: createFakeDriver({ probe: p }).driver, config: fullConfig() });
    assert.equal(report.ok, false, `nested zeroDom.${field} must not mask deleted top-level ${field}`);
    assert.equal(gateById(report, 'zero-dom').pass, false);
  }

  const ownUndefined = validProbe();
  ownUndefined.zeroDom = { queryLog: undefined };
  const ownUndefReport = await runBrowserGate({ driver: createFakeDriver({ probe: ownUndefined }).driver, config: fullConfig() });
  assert.equal(ownUndefReport.ok, false);
  assert.equal(gateById(ownUndefReport, 'zero-dom').pass, false);

  const conflicts = [
    { queryLog: ['document.querySelector("div")'] },
    { visibleNonCanvas: ['DIV#hud'] },
    { visibleNonCanvasCount: 3 },
    { canvasCount: 2 },
    { canvasWidth: 400 },
    { canvasClientHeight: 200 },
    { visibleCanvasCount: 0 },
    { canvasVisible: false },
  ];
  for (const zeroDom of conflicts) {
    const report = await runBrowserGate({
      driver: createFakeDriver({ probe: validProbe({ zeroDom }) }).driver,
      config: fullConfig(),
    });
    assert.equal(report.ok, false, `conflicting nested ${JSON.stringify(zeroDom)} must fail report`);
    assert.equal(gateById(report, 'zero-dom').pass, false);
  }

  const consistentNested = validProbe({
    zeroDom: { canvasCount: 1, visibleNonCanvas: [], queryLog: [], canvasId: 'air-canvas', canvasWidth: 800 },
  });
  const okReport = await runBrowserGate({ driver: createFakeDriver({ probe: consistentNested }).driver, config: fullConfig() });
  assert.equal(okReport.ok, true, JSON.stringify(gateById(okReport, 'zero-dom')));
  assert.equal(exitCodeForReport(okReport), 0);
});

function pValueForMask(field) {
  if (field === 'visibleNonCanvas') return [];
  if (field === 'canvasId') return 'air-canvas';
  if (field === 'canvasClientWidth') return 800;
  if (field === 'canvases') return [{ id: 'air-canvas', width: 800, height: 600, clientWidth: 800, clientHeight: 600, visible: true }];
  return { id: 'air-canvas', width: 800, height: 600, clientWidth: 800, clientHeight: 600, visible: true };
}

// ---- diagnostics & render-runs mutations ----

test('browser-gate: renderedRuns carrying occluded (true or false) fail closed', async () => {
  for (const occludedValue of [true, false]) {
    const snap = validSnapshot({
      renderedRuns: [{ kind: 'text', rect: [0, 0, 10, 10], text: 'Score 10', instanceIndex: 0, occluded: occludedValue }],
    });
    const report = await runBrowserGate({
      driver: createFakeDriver({ probe: validProbe({ diagnostics: snap }) }).driver,
      config: fullConfig(),
    });
    assert.equal(report.ok, false);
    assert.equal(gateById(report, 'diagnostics').pass, false);
    assert.equal(gateById(report, 'render-runs').pass, false);
    assert.ok(gateById(report, 'diagnostics').reasons.some((r) => r.includes('occluded')));
  }
});

test('browser-gate: empty renderedRuns array fails closed (renderedRuns non-empty required)', async () => {
  const snap = validSnapshot({ renderedRuns: [] });
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ diagnostics: snap }) }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
  assert.equal(gateById(report, 'render-runs').pass, false);
  assert.ok(gateById(report, 'diagnostics').reasons.some((r) => r.includes('non-empty')));
});

test('browser-gate: missing renderedRuns property fails closed', async () => {
  const snap = validSnapshot();
  delete snap.renderedRuns;
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ diagnostics: snap }) }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
  assert.equal(gateById(report, 'render-runs').pass, false);
});

test('browser-gate: renderedRuns missing instanceIndex fails render-run gate', async () => {
  const snap = validSnapshot({
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10] }],
  });
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ diagnostics: snap }) }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'render-runs').pass, false);
  assert.ok(gateById(report, 'render-runs').reasons.some((r) => r.includes('instanceIndex')));
});

test('browser-gate: missing window.__audit diagnostics fails closed on diagnostics and render-runs', async () => {
  const probe = validProbe({ diagnostics: null, diagnosticsPresent: false });
  const report = await runBrowserGate({ driver: createFakeDriver({ probe }).driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
  assert.equal(gateById(report, 'render-runs').pass, false);
  assert.ok(gateById(report, 'diagnostics').reasons.some((r) => r.includes('__audit')));
  assert.equal(exitCodeForReport(report), 1);
});

test('browser-gate: wrong engine tag (AIR_ENGINE_TAG must be air-native) and ready:false fail diagnostics', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver({
      probe: validProbe({ diagnostics: validSnapshot({ engine: 'webgl2-custom', ready: false }) }),
    }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, false);
  const reasons = gateById(report, 'diagnostics').reasons;
  assert.ok(reasons.some((r) => r.includes('air-native')));
  assert.ok(reasons.some((r) => r.includes('ready')));
});

test('browser-gate: invalid lastFrame fields (undefined, negative, NaN, string, missing key, non-int counts) fail closed', async () => {
  const mutations = [
    (lf) => { lf.frameMs = undefined; },
    (lf) => { lf.frameMs = -1; },
    (lf) => { lf.drawMs = NaN; },
    (lf) => { lf.layoutMs = '3'; },
    (lf) => { delete lf.drawMs; },
    (lf) => { delete lf.textureUploads; },
    (lf) => { lf.instanceCount = 1.5; },
    (lf) => { lf.drawCalls = null; },
  ];
  for (const mutate of mutations) {
    const snap = validSnapshot();
    mutate(snap.lastFrame);
    const report = await runBrowserGate({
      driver: createFakeDriver({ probe: validProbe({ diagnostics: snap }) }).driver,
      config: fullConfig(),
    });
    assert.equal(report.ok, false);
    assert.equal(gateById(report, 'diagnostics').pass, false);
    assert.equal(exitCodeForReport(report), 1);
    assert.doesNotThrow(() => JSON.stringify(report));
  }
});

test('browser-gate: lastFrame with explicit null timing fields and numeric count fields passes', async () => {
  const snap = validSnapshot();
  snap.lastFrame = {
    frameMs: null,
    layoutMs: null,
    buildMs: null,
    uploadMs: null,
    drawMs: null,
    instanceCount: 0,
    drawCalls: 0,
    textureUploads: 0,
  };
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ diagnostics: snap }) }).driver,
    config: fullConfig(),
  });
  assert.equal(gateById(report, 'diagnostics').pass, true, gateById(report, 'diagnostics').reasons.join('; '));
});

// ---- circular / malformed / serializability fail-closed ----

test('browser-gate: circular probe object fails closed without throwing and report stays JSON-serializable', async () => {
  const circularProbe = validProbe();
  circularProbe.self = circularProbe;
  circularProbe.extra = { ref: circularProbe };
  const { driver } = createFakeDriver({ probe: circularProbe });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'probe').pass, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
  assert.equal(exitCodeForReport(report), 1);
  assert.doesNotThrow(() => JSON.stringify(report));
  assert.ok(gateById(report, 'probe').reasons.some((r) => r.includes('circular')));
});

test('browser-gate: circular visibleNonCanvas or non-plain evidence fails zero-dom/probe closed', async () => {
  const item = { tag: 'DIV' };
  item.self = item;
  const probe = validProbe({ visibleNonCanvas: [item] });
  const report = await runBrowserGate({ driver: createFakeDriver({ probe }).driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.doesNotThrow(() => JSON.stringify(report));

  const weird = new Map([['k', 'v']]);
  assert.equal(inspectSerializable({ a: weird }).ok, false);
  assert.equal(inspectSerializable({ a: 10n }).ok, false);
  assert.equal(inspectSerializable({ a: () => 1 }).ok, false);
  assert.equal(inspectSerializable({ a: Infinity }).ok, false);

  const getterTrap = {};
  Object.defineProperty(getterTrap, 'boom', {
    enumerable: true,
    get() { throw new Error('getter exploded'); },
  });
  assert.equal(inspectSerializable(getterTrap).ok, false);
});

test('browser-gate: malformed probe shapes (null, number, array, garbage string) fail closed without throwing', async () => {
  for (const bad of [null, 42, [1, 2, 3], 'this is { not json', undefined, true]) {
    const report = await runBrowserGate({
      driver: createFakeDriver({ probe: bad }).driver,
      config: fullConfig(),
    });
    assert.equal(report.ok, false, `expected fail for ${String(bad)}`);
    assert.equal(gateById(report, 'probe').pass, false);
    assert.equal(exitCodeForReport(report), 1);
  }
});

test('browser-gate: JSON-string probe return is accepted; non-JSON string is rejected', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver({ jsonStringReturn: true }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, true);
});

test('browser-gate: driver.evaluate throwing fails closed and returns deterministic report', async () => {
  const { driver, state } = createFakeDriver();
  state.evaluateImpl = () => {
    throw new Error('page crashed during evaluate');
  };
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(exitCodeForReport(report), 1);
  assert.equal(gateById(report, 'probe').pass, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
  assert.ok(gateById(report, 'probe').reasons.some((r) => r.includes('page crashed during evaluate')));
});

test('browser-gate: missing driver or missing evaluate fails closed without throwing', async () => {
  for (const badArgs of [{}, { driver: null }, { driver: {} }, { driver: 'page' }]) {
    const report = await runBrowserGate(badArgs);
    assert.equal(report.ok, false);
    assert.equal(exitCodeForReport(report), 1);
  }
});

// ---- pixel gate ----

test('browser-gate: pixel diff over thresholds fails pixel gate and surfaces diff metrics', async () => {
  const differentPng = makeRgbaPng(16, 16, [30, 60, 90, 255], (data) => {
    data[0] = 255;
    data[1] = 0;
    data[2] = 0;
  });
  const { driver } = createFakeDriver({ png: differentPng });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'pixel').pass, false);
  assert.equal(report.metrics.pixel.diffPixels, 1);
  assert.equal(report.metrics.pixel.maxChannelDiff, 225);
  assert.ok(gateById(report, 'pixel').reasons.some((r) => r.includes('exceeds limit')));
  assert.equal(exitCodeForReport(report), 1);
});

test('browser-gate: relaxed pixelThresholds permit small bounded pixel diff; strict default rejects it', async () => {
  const almostEqualPng = makeRgbaPng(16, 16, [30, 60, 90, 255], (data) => {
    data[0] += 2;
  });
  const { driver } = createFakeDriver({ png: almostEqualPng });
  const strict = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(strict.ok, false);

  const relaxed = await runBrowserGate({
    driver,
    config: fullConfig({
      pixelThresholds: { maxDiffPixels: 1, maxDiffRatio: 0.005, maxChannelDiff: 4, maxInkMass: 0.001 },
    }),
  });
  assert.equal(gateById(relaxed, 'pixel').pass, true, gateById(relaxed, 'pixel').reasons.join('; '));
  assert.equal(relaxed.ok, true);
});

test('browser-gate: screenshot size mismatch, corrupt PNG, or missing screenshotPng fails closed when golden set', async () => {
  const wrongSize = await runBrowserGate({
    driver: createFakeDriver({ png: makeRgbaPng(8, 8, [30, 60, 90, 255]) }).driver,
    config: fullConfig(),
  });
  assert.equal(wrongSize.ok, false);
  assert.equal(gateById(wrongSize, 'pixel').pass, false);

  const corrupt = await runBrowserGate({
    driver: createFakeDriver({ png: new Uint8Array([1, 2, 3, 4]) }).driver,
    config: fullConfig(),
  });
  assert.equal(corrupt.ok, false);
  assert.equal(gateById(corrupt, 'pixel').pass, false);

  const noShot = await runBrowserGate({
    driver: createFakeDriver({ omitScreenshot: true }).driver,
    config: fullConfig(),
  });
  assert.equal(noShot.ok, false);
  assert.equal(gateById(noShot, 'pixel').pass, false);

  const throwingShot = await runBrowserGate({
    driver: createFakeDriver({ screenshotImpl: () => { throw new Error('GPU context lost'); } }).driver,
    config: fullConfig(),
  });
  assert.equal(throwingShot.ok, false);
  assert.equal(gateById(throwingShot, 'pixel').pass, false);
});

test('browser-gate: unknown pixel threshold keys fail closed instead of being silently ignored', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver().driver,
    config: fullConfig({ pixelThresholds: { maxAllowedDiff: 999 } }),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'pixel').pass, false);
});

test('browser-gate: prototype-named unknown pixel threshold keys fail closed (constructor/toString/__proto__)', async () => {
  // `in` would match these via Object.prototype; an own-property check must
  // still classify them as unknown keys. The JSON round-trip proves the
  // caller-config (JSON) shape fails closed.
  for (const key of ['constructor', 'toString', '__proto__']) {
    const pixelThresholds = JSON.parse(JSON.stringify({ maxDiffPixels: 999, [key]: 1 }));
    const report = await runBrowserGate({
      driver: createFakeDriver().driver,
      config: fullConfig({ pixelThresholds }),
    });
    assert.equal(report.ok, false, `${key} must fail closed`);
    assert.equal(gateById(report, 'pixel').pass, false, `${key} must fail closed`);
    assert.ok(
      gateById(report, 'pixel').reasons.some((r) => r.includes('unknown pixel threshold key') && r.includes(key)),
      `${key}: ${gateById(report, 'pixel').reasons.join('; ')}`,
    );
  }
});

// ---- recall gate ----

test('browser-gate: recall miss fails recall gate with strict threshold 1 and missing list', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver().driver,
    config: fullConfig({ expectedRuns: ['Score 10', 'Multiplier x2'] }),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'recall').pass, false);
  assert.deepEqual(report.metrics.recall.missing, ['Multiplier x2']);
  assert.equal(report.metrics.recall.recall, 0.5);
  assert.equal(exitCodeForReport(report), 1);
});

test('browser-gate: recall with duplicate expected texts counts multiset occurrences strictly', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver().driver,
    config: fullConfig({ expectedRuns: ['Score 10', 'Score 10'] }),
  });
  assert.equal(gateById(report, 'recall').pass, false);
  assert.deepEqual(report.metrics.recall.missing, ['Score 10']);
});

test('browser-gate: malformed expectedRuns fails closed without throwing', async () => {
  for (const bad of [123, ['', ''], [null], [42]]) {
    const report = await runBrowserGate({
      driver: createFakeDriver().driver,
      config: fullConfig({ expectedRuns: bad }),
    });
    assert.equal(report.ok, false);
    assert.equal(gateById(report, 'recall').pass, false);
  }
});

// ---- console / errors gate ----

test('browser-gate: console error messages fail console gate when zero console errors required', async () => {
  const { driver, state } = createFakeDriver({ consoleMessages: [{ type: 'error', text: 'WebGL error' }] });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'console').pass, false);
  assert.equal(exitCodeForReport(report), 1);
});

test('browser-gate: non-error console messages (log/warn) pass console gate', async () => {
  const { driver } = createFakeDriver({
    consoleMessages: [
      { type: 'log', text: 'mounted' },
      { type: 'warning', text: 'font fallback' },
      { type: 'warning', text: 'note' },
    ],
  });
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(gateById(report, 'console').pass, true);
});

test('browser-gate: driver.errors() page errors fail closed, even with requireZeroConsoleErrors=false', async () => {
  const { driver } = createFakeDriver({ errors: ['Uncaught TypeError: boom'] });
  const report = await runBrowserGate({ driver, config: fullConfig({ requireZeroConsoleErrors: false, maxConsoleErrors: 10 }) });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'console').pass, false);
});

test('browser-gate: requireZeroConsoleErrors=false requires valid maxConsoleErrors (integer >= 0)', async () => {
  for (const extra of [
    {},
    { maxConsoleErrors: 'bad' },
    { maxConsoleErrors: -1 },
    { maxConsoleErrors: 1.5 },
    { maxConsoleErrors: NaN },
    { maxConsoleErrors: Infinity },
    { maxConsoleErrors: null },
  ]) {
    const { driver } = createFakeDriver({
      consoleMessages: Array.from({ length: 50 }, () => ({ type: 'error', text: 'err' })),
      probe: validProbe({ consoleErrorCount: 50 }),
    });
    const report = await runBrowserGate({
      driver,
      config: fullConfig({ requireZeroConsoleErrors: false, ...extra }),
    });
    assert.equal(report.ok, false, `expected fail for maxConsoleErrors=${String(extra.maxConsoleErrors)}`);
    assert.equal(gateById(report, 'console').pass, false);
    assert.equal(exitCodeForReport(report), 1);
  }

  const withinLimit = await runBrowserGate({
    driver: createFakeDriver({ consoleMessages: [{ type: 'error', text: 'one' }], probe: validProbe({ consoleErrorCount: 0 }) }).driver,
    config: fullConfig({ requireZeroConsoleErrors: false, maxConsoleErrors: 1 }),
  });
  assert.equal(gateById(withinLimit, 'console').pass, true, gateById(withinLimit, 'console').reasons.join('; '));
  assert.equal(withinLimit.ok, true);

  const overLimit = await runBrowserGate({
    driver: createFakeDriver({ consoleMessages: [{ type: 'error', text: 'one' }, { type: 'error', text: 'two' }], probe: validProbe({ consoleErrorCount: 0 }) }).driver,
    config: fullConfig({ requireZeroConsoleErrors: false, maxConsoleErrors: 1 }),
  });
  assert.equal(gateById(overLimit, 'console').pass, false);
});

test('browser-gate: createDriverFromAdapter consoleErrors non-array return fails console gate closed', async () => {
  for (const broken of ['CHANNEL BROKE', null, undefined, { oops: true }, new Error('channel broke'), 42]) {
    const adapter = {
      evaluate: async () => validProbe(),
      consoleErrors: () => broken,
    };
    const driver = createDriverFromAdapter(adapter);
    const report = await runBrowserGate({ driver, config: fullConfig({ requireZeroConsoleErrors: true }) });
    assert.equal(report.ok, false, `consoleErrors -> ${String(broken)} must fail report`);
    assert.equal(gateById(report, 'console').pass, false);
    assert.equal(gateById(report, 'console').reasons.some((r) => r.includes('must return an array')), true);
    assert.equal(exitCodeForReport(report), 1);
  }

  const defaultPolicyBroken = await runBrowserGate({
    driver: createDriverFromAdapter({ evaluate: async () => validProbe(), consoleErrors: () => 'BROKEN' }),
    config: fullConfig({ requireZeroConsoleErrors: undefined }),
  });
  assert.equal(gateById(defaultPolicyBroken, 'console').pass, false);

  const validAdapterDriver = createDriverFromAdapter({
    evaluate: async () => validProbe(),
    consoleErrors: () => ['Error: boom'],
  });
  const validArrayReport = await runBrowserGate({ driver: validAdapterDriver, config: fullConfig({ requireZeroConsoleErrors: true }) });
  assert.equal(gateById(validArrayReport, 'console').pass, false);
  assert.equal(validArrayReport.metrics.consoleErrors, 1);

  const cleanAdapterDriver = createDriverFromAdapter({
    evaluate: async () => validProbe(),
    screenshot: () => GOLDEN_PNG,
    consoleErrors: async () => [],
    errors: () => [],
  });
  const cleanReport = await runBrowserGate({ driver: cleanAdapterDriver, config: fullConfig({ requireZeroConsoleErrors: true }) });
  assert.equal(gateById(cleanReport, 'console').pass, true, gateById(cleanReport, 'console').reasons.join('; '));
  assert.equal(cleanReport.ok, true);
});

test('browser-gate: malformed return from consoleMessages()/errors() fails closed', async () => {
  const { driver } = createFakeDriver();
  driver.consoleMessages = () => 'not an array';
  driver.errors = () => null;
  const report = await runBrowserGate({ driver, config: fullConfig() });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'console').pass, false);
});

// ---- frame budget stats & gate ----

test('browser-gate: summarizeFrameSamples computes deterministic stats and rejects bad samples', async () => {
  const s = summarizeFrameSamples([20, 10, 30, 40]);
  assert.equal(s.ok, true);
  assert.equal(s.count, 4);
  assert.equal(s.min, 10);
  assert.equal(s.max, 40);
  assert.equal(s.mean, 25);
  assert.equal(s.p50, 25);
  assert.ok(Math.abs(s.p99 - 39.7) < 1e-9);
  assert.equal(summarizeFrameSamples([]).ok, false);
  assert.equal(summarizeFrameSamples([NaN]).ok, false);
  assert.equal(summarizeFrameSamples([-1]).ok, false);

  const report = await runBrowserGate({
    driver: createFakeDriver().driver,
    config: fullConfig({ frameBudget: undefined }),
  });
  assert.equal(report.ok, true);
  assert.equal(gateById(report, 'frame-budget').status, 'skipped');
  assert.equal(report.metrics.frames.count, 8);
});

test('browser-gate: frame budget exceeded (p99 or maxFrameMs) fails frame-budget gate', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ frameSamples: [15, 16, 17, 45] }) }).driver,
    config: fullConfig({ frameBudget: { maxP99Ms: 20 } }),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'frame-budget').pass, false);
  assert.ok(gateById(report, 'frame-budget').reasons.some((r) => r.includes('p99')));

  const noSamples = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ frameSamples: null }) }).driver,
    config: fullConfig({ frameBudget: { maxP99Ms: 20 } }),
  });
  assert.equal(noSamples.ok, false);
  assert.equal(gateById(noSamples, 'frame-budget').pass, false);
});

test('browser-gate: hostile Proxy inputs on args, driver, config or probe fail closed without rejecting', async () => {
  const evil = new Proxy({}, {
    get() { throw new Error('get trap'); },
    getOwnPropertyDescriptor() { throw new Error('desc trap'); },
    ownKeys() { throw new Error('keys trap'); },
    getPrototypeOf() { throw new Error('proto trap'); },
  });
  const cases = [
    { driver: evil },
    { driver: { evaluate: async () => evil } },
    { config: evil, driver: { evaluate: async () => validProbe() } },
    evil,
  ];
  for (const args of cases) {
    const report = await runBrowserGate(args);
    assert.equal(report.ok, false);
    assert.equal(exitCodeForReport(report), 1);
    assert.doesNotThrow(() => JSON.stringify(report));
  }
});

test('browser-gate: __proto__ or constructor keys in probe/diagnostics never pollute Object.prototype', async () => {
  const jsonText = '{"canvasCount":1,"visibleNonCanvas":[],"queryLog":[],"__proto__":{"polluted":true},"diagnostics":{"__proto__":{"x":1}}}';
  const report = await runBrowserGate({
    driver: { evaluate: async () => JSON.parse(jsonText), screenshotPng: async () => GOLDEN_PNG },
    config: fullConfig(),
  });
  assert.equal({}.polluted, undefined);
  assert.equal(report.ok, false);
  assert.doesNotThrow(() => JSON.stringify(report));
});

test('browser-gate: frameBudget unknown keys and empty object fail closed', async () => {
  for (const badBudget of [{}, { maxP99: 1 }, { maxP99Ms: 20, typoKey: 5 }, { minSamples: 1, extra: true }, { maxP99Ms: undefined }]) {
    const report = await runBrowserGate({
      driver: createFakeDriver({ probe: validProbe({ frameSamples: [500, 600, 700] }) }).driver,
      config: fullConfig({ frameBudget: badBudget }),
    });
    assert.equal(report.ok, false, `frameBudget ${JSON.stringify(badBudget)} must fail report`);
    assert.equal(gateById(report, 'frame-budget').pass, false);
    assert.equal(gateById(report, 'frame-budget').status, 'evaluated');
  }

  for (const badValue of [{ maxP99Ms: '20' }, { maxP99Ms: -1 }, { minSamples: -1 }, { minSamples: 1.5 }]) {
    const report = await runBrowserGate({
      driver: createFakeDriver().driver,
      config: fullConfig({ frameBudget: badValue }),
    });
    assert.equal(gateById(report, 'frame-budget').pass, false);
  }

  const minOnly = await runBrowserGate({
    driver: createFakeDriver().driver,
    config: fullConfig({ frameBudget: { minSamples: 4 } }),
  });
  assert.equal(gateById(minOnly, 'frame-budget').pass, true, gateById(minOnly, 'frame-budget').reasons.join('; '));
  assert.equal(minOnly.ok, true);
});

// ---- stateful getters / Proxies never-reject regressions ----

test('browser-gate: stateful getter on probe.zeroDom (2nd read throws) never rejects and fails closed', async () => {
  let reads = 0;
  const probe = validProbe();
  Object.defineProperty(probe, 'zeroDom', {
    enumerable: true,
    get() {
      reads += 1;
      if (reads === 1) return { canvasCount: 1, canvasWidth: 800 };
      throw new Error('getter trap exploded on 2nd read');
    },
  });
  const report = await runBrowserGate({ driver: createFakeDriver({ probe }).driver, config: fullConfig() });
  assert.ok(report && typeof report === 'object');
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'probe').pass, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
  assert.equal(exitCodeForReport(report), 1);
  assert.doesNotThrow(() => JSON.stringify(report));

  let probeNestedReads = 0;
  const nested = { canvasCount: 1, visibleNonCanvas: [], queryLog: [] };
  Object.defineProperty(nested, 'canvasWidth', {
    enumerable: true,
    get() {
      probeNestedReads += 1;
      if (probeNestedReads <= 2) return 800;
      throw new Error('nested getter exploded after snapshot');
    },
  });
  const p2 = validProbe();
  p2.zeroDom = nested;
  const report2 = await runBrowserGate({ driver: createFakeDriver({ probe: p2 }).driver, config: fullConfig() });
  assert.equal(report2.ok, true);
  assert.equal(exitCodeForReport(report2), 0);
  assert.ok(probeNestedReads <= 2, `nested getter must only be read during guarded snapshot (reads=${probeNestedReads})`);
});

test('browser-gate: stateful array element getter on probe.frameSamples[0] never rejects and fails closed', async () => {
  let reads = 0;
  const samples = [16, 15, 14];
  Object.defineProperty(samples, 0, {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      if (reads === 1) return 16;
      throw new Error('frameSamples[0] getter exploded');
    },
  });
  const probe = validProbe({ frameSamples: samples });
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe }).driver,
    config: fullConfig({ frameBudget: { maxP99Ms: 20 } }),
  });
  assert.ok(report && Array.isArray(report.gates));
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'probe').pass, false);
  assert.equal(exitCodeForReport(report), 1);
  assert.doesNotThrow(() => JSON.stringify(report));
});

test('browser-gate: Proxy on probe throwing on 2nd canvasWidth read never rejects and fails closed', async () => {
  const target = validProbe();
  let cwReads = 0;
  const proxied = new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'canvasWidth') {
        cwReads += 1;
        if (cwReads >= 2) throw new Error('Proxy canvasWidth trap threw on 2nd read');
      }
      return Reflect.get(obj, prop, receiver);
    },
  });
  const report = await runBrowserGate({ driver: createFakeDriver({ probe: proxied }).driver, config: fullConfig() });
  assert.ok(report && Array.isArray(report.gates));
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'probe').pass, false);
  assert.equal(exitCodeForReport(report), 1);
  assert.doesNotThrow(() => JSON.stringify(report));
});

// ---- report determinism & exit helpers ----

test('browser-gate: two runs produce deep-equal, byte-identical JSON reports with no timestamps', async () => {
  const makeReorderedProbe = () => {
    const p = validProbe();
    const reversedDiag = {};
    for (const k of Object.keys(p.diagnostics).reverse()) reversedDiag[k] = p.diagnostics[k];
    p.diagnostics = reversedDiag;
    return p;
  };
  const a = await runBrowserGate({ driver: createFakeDriver({ probe: makeReorderedProbe }).driver, config: fullConfig() });
  const b = await runBrowserGate({ driver: createFakeDriver().driver, config: fullConfig() });
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(!('timestamp' in a) && !('generatedAt' in a) && !('date' in a));
});

test('browser-gate: exitCodeForReport cross-checks ok and gates and rejects forged/malformed reports', () => {
  assert.equal(exitCodeForReport({ schema: 'air-browser-gate/1', ok: true, gates: BROWSER_GATE_IDS.map((id) => ({ id, pass: true, status: 'evaluated', reasons: [] })) }), 0);
  assert.equal(exitCodeForReport({ ok: true, gates: [{ id: 'a', pass: true }] }), 1);
  assert.equal(exitCodeForReport({ schema: 'air-browser-gate/1', ok: true, gates: [{ id: 'a', pass: true }] }), 1);
  assert.equal(exitCodeForReport({ schema: 'air-browser-gate/1', ok: true, gates: BROWSER_GATE_IDS.map((id) => ({ id, pass: id === 'probe' ? false : true, status: 'evaluated', reasons: [] })) }), 1);
  assert.equal(exitCodeForReport({ ok: false, gates: [{ id: 'a', pass: true }] }), 1);
  assert.equal(exitCodeForReport({ ok: true, gates: [] }), 1);
  assert.equal(exitCodeForReport({ ok: true }), 1);
  assert.equal(exitCodeForReport(null), 1);
  assert.equal(exitCodeForReport(undefined), 1);
  assert.equal(exitCodeForReport('pass'), 1);
});

test('browser-gate: assertBrowserGate throws structured BrowserGateError carrying report and failedGates', async () => {
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe: validProbe({ canvasCount: 2 }) }).driver,
    config: fullConfig(),
  });
  let caught = null;
  try {
    assertBrowserGate(report);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof BrowserGateError);
  assert.equal(caught.name, 'BrowserGateError');
  assert.equal(caught.report, report);
  assert.ok(caught.failedGates.includes('zero-dom'));
});

// ---- virtual clock driving ----

test('browser-gate: deterministic virtual clock drive invokes in-page step hook with fixed timestamps', async () => {
  const seen = [];
  const { driver } = createFakeDriver({
    evaluateImpl: async (arg) => {
      if (typeof arg === 'string' && arg.includes('__airStepFrame')) {
        const match = arg.match(/const ts = ([0-9.]+);/);
        seen.push(Number(match[1]));
        return true;
      }
      return validProbe();
    },
  });
  const report = await runBrowserGate({
    driver,
    config: fullConfig({ drive: { frameCount: 3, deltaMs: 16, startTimeMs: 100 } }),
  });
  assert.equal(report.ok, true);
  assert.deepEqual(seen, [116, 132, 148]);
  assert.deepEqual(report.metrics.virtualClockDrive, { ok: true, completedFrames: 3, reason: null });

  const { driver: noHook } = createFakeDriver({ evaluateImpl: async () => validProbe() });
  const failedDrive = await runBrowserGate({
    driver: noHook,
    config: fullConfig({ drive: { frameCount: 1, deltaMs: 16 } }),
  });
  assert.equal(failedDrive.ok, false);
  assert.equal(gateById(failedDrive, 'probe').pass, false);
});

// ---- real in-page probe script execution (node:vm simulated page, no Chrome) ----

function makeFakeDomPage({ withAudit = true, extraVisibleDiv = false, canvasProps = {} } = {}) {
  const elements = [];
  function makeEl(tagName, props = {}) {
    const cssW = props.cssWidth ?? props.clientWidth ?? props.width ?? 100;
    const cssH = props.cssHeight ?? props.clientHeight ?? props.height ?? 20;
    const el = {
      tagName: tagName.toUpperCase(),
      id: props.id || '',
      className: props.className || '',
      width: props.width ?? 0,
      height: props.height ?? 0,
      clientWidth: props.clientWidth ?? cssW,
      clientHeight: props.clientHeight ?? cssH,
      offsetWidth: props.offsetWidth ?? cssW,
      offsetHeight: props.offsetHeight ?? cssH,
      style: { display: props.display || 'block', visibility: 'visible', opacity: '1' },
      getAttribute: (name) => (name === 'hidden' && props.hidden ? '' : null),
      getClientRects: () => (props.visible === false ? [] : [{ width: cssW, height: cssH }]),
      getBoundingClientRect: () => ({ width: cssW, height: cssH, x: 0, y: 0 }),
    };
    elements.push(el);
    return el;
  }

  makeEl('html', { width: 800, height: 600 });
  makeEl('body', { width: 800, height: 600 });
  const canvas = makeEl('canvas', { id: SCREEN_CANVAS_ID, width: 800, height: 600, ...canvasProps });
  makeEl('script');
  if (extraVisibleDiv) {
    makeEl('div', { id: 'hud-overlay', className: 'panel open', width: 200, height: 40 });
  }
  makeEl('div', { id: 'hidden-shim', display: 'none', width: 500, height: 500 });

  const sandbox = {
    document: {
      querySelectorAll(selector) {
        if (selector === '*') return elements;
        if (selector === 'canvas') return elements.filter((e) => e.tagName === 'CANVAS');
        return [];
      },
    },
    getComputedStyle: (el) => el.style,
    __domQueryLog: ['canvas.getContext("webgl2")', 'gl.drawArrays(gl.TRIANGLES, 0, 6)'],
    __airFrameSamples: [14, 15, 16],
    __airConsoleErrorCount: 0,
  };
  if (withAudit) sandbox.__audit = validSnapshot();
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return { sandbox, canvas };
}

test('browser-gate: buildBrowserProbeScript runs self-contained inside vm and collects clean page evidence', async () => {
  const { sandbox } = makeFakeDomPage();
  sandbox.__airFrameSamples = [14, 15, 16, 15.5, 15.2, 15.7];
  const script = buildBrowserProbeScript();
  const probe = vm.runInNewContext(script, sandbox, { timeout: 2000 });
  assert.equal(probe.canvasCount, 1);
  assert.equal(probe.canvasId, 'air-canvas');
  assert.equal(probe.canvasVisible, true);
  assert.equal(probe.visibleNonCanvasCount, 0);
  assert.deepEqual([...probe.visibleNonCanvas], []);
  assert.equal(probe.diagnosticsPresent, true);
  assert.equal(probe.diagnostics.engine, 'air-native');
  assert.deepEqual([...probe.frameSamples], [14, 15, 16, 15.5, 15.2, 15.7]);
  assert.equal(probe.consoleErrorCount, 0);

  const report = await runBrowserGate({ driver: createFakeDriver({ probe }).driver, config: fullConfig() });
  assert.equal(report.ok, true, JSON.stringify(report.gates.filter((g) => !g.pass)));
});

test('browser-gate: buildBrowserProbeScript detects visible DOM UI and missing/circular __audit in vm', () => {
  const dirtyPage = makeFakeDomPage({ extraVisibleDiv: true });
  const probeDirty = vm.runInNewContext(buildBrowserProbeScript(), dirtyPage.sandbox);
  assert.equal(probeDirty.visibleNonCanvasCount, 1);
  assert.ok(probeDirty.visibleNonCanvas[0].includes('DIV#hud-overlay'));

  const noAuditPage = makeFakeDomPage({ withAudit: false });
  const probeNoAudit = vm.runInNewContext(buildBrowserProbeScript(), noAuditPage.sandbox);
  assert.equal(probeNoAudit.diagnosticsPresent, false);
  assert.equal(probeNoAudit.diagnostics, null);

  const circPage = makeFakeDomPage();
  circPage.sandbox.__audit.self = circPage.sandbox.__audit;
  const probeCirc = vm.runInNewContext(buildBrowserProbeScript(), circPage.sandbox);
  assert.equal(probeCirc.diagnosticsPresent, true);
  assert.equal(probeCirc.diagnosticsSerializable, false);
  assert.equal(probeCirc.diagnostics, null);

  assert.doesNotThrow(() => JSON.stringify(probeCirc));
});

test('browser-gate: collectAirBrowserEvidenceInPage runs directly against injected globalThis-like DOM in vm', () => {
  const page = makeFakeDomPage({ extraVisibleDiv: true });
  const probe = vm.runInNewContext(
    `(${collectAirBrowserEvidenceInPage.toString()})(${JSON.stringify({ canvasId: 'air-canvas' })})`,
    page.sandbox,
  );
  assert.equal(probe.visibleNonCanvasCount, 1);
});

test('browser-gate: CSS-zero-size canvas (clientWidth/Height 0, non-zero backing size, 1 client rect) fails zero-dom', async () => {
  const page = makeFakeDomPage({
    canvasProps: { width: 800, height: 600, clientWidth: 0, clientHeight: 0, cssWidth: 0, cssHeight: 0, offsetWidth: 0, offsetHeight: 0 },
  });
  const probe = vm.runInNewContext(buildBrowserProbeScript(), page.sandbox);
  assert.equal(probe.canvasCount, 1);
  assert.equal(probe.canvasWidth, 800);
  assert.equal(probe.canvasHeight, 600);
  assert.equal(probe.canvasVisible, false);
  assert.equal(probe.visibleCanvasCount, 0);
  assert.equal(probe.canvasClientWidth, 0);
  assert.equal(probe.canvasClientHeight, 0);

  const report = await runBrowserGate({
    driver: createFakeDriver({ probe }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'zero-dom').pass, false);
  assert.equal(exitCodeForReport(report), 1);

  const zeroRectOnly = await runBrowserGate({
    driver: createFakeDriver({
      probe: validProbe({
        canvasVisible: true,
        canvasRectWidth: 0,
        canvasRectHeight: 0,
        canvas: { id: 'air-canvas', width: 800, height: 600, clientWidth: 800, clientHeight: 600, rectWidth: 0, rectHeight: 0, visible: true },
      }),
    }).driver,
    config: fullConfig(),
  });
  assert.equal(gateById(zeroRectOnly, 'zero-dom').pass, false);
});

test('browser-gate: in-page probe output from missing-__audit page fails full browser gate closed', async () => {
  const noAuditPage = makeFakeDomPage({ withAudit: false });
  const probe = vm.runInNewContext(buildBrowserProbeScript(), noAuditPage.sandbox);
  const report = await runBrowserGate({
    driver: createFakeDriver({ probe }).driver,
    config: fullConfig(),
  });
  assert.equal(report.ok, false);
  assert.equal(gateById(report, 'diagnostics').pass, false);
});

// ---- createDriverFromAdapter helper ----

test('browser-gate: createDriverFromAdapter adapts screenshot (Uint8Array/base64), console arrays and errors', async () => {
  const adapter = {
    evaluate: (script) => (typeof script === 'string' && script.includes('__airStepFrame') ? true : validProbe()),
    screenshot: () => Buffer.from(GOLDEN_PNG).toString('base64'),
    consoleMessages: [{ type: 'log', text: 'ok' }],
    errors: [],
    closed: false,
    close() {
      this.closed = true;
    },
  };
  const driver = createDriverFromAdapter(adapter);
  assert.equal(typeof driver.evaluate, 'function');
  assert.equal(typeof driver.screenshotPng, 'function');
  assert.equal(typeof driver.consoleMessages, 'function');
  assert.equal(typeof driver.errors, 'function');

  const report = await runBrowserGate({ driver, config: fullConfig({ closeDriver: true }) });
  assert.equal(report.ok, true, JSON.stringify(report.gates.filter((g) => !g.pass)));
  assert.equal(adapter.closed, true);

  assert.throws(() => createDriverFromAdapter(null), TypeError);
  assert.throws(() => createDriverFromAdapter({}), TypeError);
});

test('browser-gate: index.mjs barrel re-exports browser-gate API', () => {
  assert.equal(barrel.runBrowserGate, runBrowserGate);
  assert.equal(barrel.exitCodeForReport, exitCodeForReport);
  assert.equal(barrel.assertBrowserGate, assertBrowserGate);
  assert.equal(barrel.createDriverFromAdapter, createDriverFromAdapter);
  assert.equal(barrel.BrowserGateError, BrowserGateError);
});

test('browser-gate hygiene: new module and test use LF, no drive letters, only node: built-ins and relative imports', () => {
  const files = [
    'tools/air-gate/browser-gate.mjs',
    'tools/air-gate/index.mjs',
    'test/air-gate/browser-gate.test.mjs',
  ];
  const drivePattern = new RegExp('[A-Za-z]:[\\\\/]');
  for (const rel of files) {
    const text = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF only`);
    assert.equal(drivePattern.test(text), false, `${rel} must not hardcode drive letters`);
    const importRe = /(?:import|from)\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(text)) !== null) {
      const spec = m[1];
      assert.ok(spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'), `unexpected import ${spec} in ${rel}`);
      assert.equal(/playwright|puppeteer/i.test(spec), false, `browser automation library import forbidden in ${rel}`);
    }
    if (rel.startsWith('tools/')) {
      assert.equal(/playwright|puppeteer/i.test(text), false, `${rel} must not reference browser automation libraries`);
    }
  }
});
