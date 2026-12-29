/**
 * Pure report/evidence evaluators for the AIR1 static browser demo gate.
 *
 * Zero side effects, zero timestamps, zero random values: deterministic functions over captured
 * evidence (probe, diagnostics, screenshot PNG bytes, console messages, page errors, hidden state).
 */

import { decodePng } from '../air-gate/png-diff.mjs';
import { checkDiagnosticsSnapshot, validateDiagnosticsSnapshot } from '../air-gate/diagnostics-check.mjs';
import { evaluateRenderRunGate, assertNoDomUiEvidence } from '../air-gate/render-run-check.mjs';
import { runBrowserGate } from '../air-gate/browser-gate.mjs';

export const DEMO_GATE_SCHEMA = 'air1-static-demo-gate/1';
export const DEFAULT_EXPECTED_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function stableSortObject(value) {
  if (Array.isArray(value)) return value.map(stableSortObject);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableSortObject(value[key]);
    }
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(stableSortObject(value), null, 2);
}

export function samplePixel(image, x, y) {
  const px = Math.trunc(Number(x));
  const py = Math.trunc(Number(y));
  if (!image || !Number.isInteger(px) || !Number.isInteger(py)) return null;
  if (px < 0 || py < 0 || px >= image.width || py >= image.height) return null;
  const base = (py * image.width + px) * 4;
  return [
    image.data[base],
    image.data[base + 1],
    image.data[base + 2],
    image.data[base + 3],
  ];
}

export function colorDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return Infinity;
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/**
 * Non-blank analysis + expected sample probes over a decoded PNG image.
 */
export function evaluateScreenshotPixels(pngBytes, options = {}) {
  const reasons = [];
  const expectedWidth = Number.isInteger(options.width) ? options.width : DEFAULT_EXPECTED_VIEWPORT.width;
  const expectedHeight = Number.isInteger(options.height) ? options.height : DEFAULT_EXPECTED_VIEWPORT.height;
  const probes = Array.isArray(options.probes) ? options.probes : [];

  if (!pngBytes || (pngBytes.byteLength ?? 0) === 0) {
    return {
      pass: false,
      reasons: ['screenshot PNG bytes missing or empty (fail-closed)'],
      screenshot: null,
      pixelProbes: [],
    };
  }

  let image;
  try {
    image = decodePng(pngBytes);
  } catch (err) {
    return {
      pass: false,
      reasons: [`screenshot PNG decode failed: ${err && err.message ? err.message : String(err)}`],
      screenshot: null,
      pixelProbes: [],
    };
  }

  if (image.width !== expectedWidth || image.height !== expectedHeight) {
    reasons.push(`screenshot size ${image.width}x${image.height} does not match expected ${expectedWidth}x${expectedHeight}`);
  }

  const histogram = new Map();
  let nonBlackPixels = 0;
  const totalPixels = image.width * image.height;
  for (let i = 0; i < totalPixels; i += 1) {
    const base = i * 4;
    const r = image.data[base];
    const g = image.data[base + 1];
    const b = image.data[base + 2];
    const key = `${r},${g},${b}`;
    histogram.set(key, (histogram.get(key) || 0) + 1);
    if (r > 4 || g > 4 || b > 4) nonBlackPixels += 1;
  }

  const distinctColors = histogram.size;
  const nonBlackRatio = totalPixels > 0 ? nonBlackPixels / totalPixels : 0;
  if (distinctColors < 4) {
    reasons.push(`screenshot is blank/nearly uniform: distinctColors=${distinctColors} (<4)`);
  }
  if (nonBlackRatio < 0.5) {
    reasons.push(`screenshot non-black pixel ratio ${nonBlackRatio.toFixed(4)} < 0.5`);
  }

  const probeResults = [];
  for (const probe of probes) {
    if (!isPlainObject(probe) || typeof probe.name !== 'string') {
      reasons.push('malformed pixel probe specification');
      continue;
    }
    const actual = samplePixel(image, probe.x, probe.y);
    const tol = Number.isFinite(probe.tolerance) ? probe.tolerance : 8;
    if (!actual) {
      reasons.push(`pixel probe "${probe.name}" coordinate (${probe.x},${probe.y}) outside screenshot`);
      probeResults.push({ name: probe.name, x: probe.x, y: probe.y, actual: null, expected: probe.expected, maxDiff: null, pass: false });
      continue;
    }
    const maxDiff = colorDistance(actual, probe.expected);
    const pass = maxDiff <= tol;
    if (!pass) {
      reasons.push(
        `pixel probe "${probe.name}" at (${probe.x},${probe.y}) actual=[${actual.slice(0, 3).join(',')}] expected=[${(probe.expected || []).slice(0, 3).join(',')}] maxDiff=${maxDiff} > tolerance ${tol}`,
      );
    }
    probeResults.push({
      name: probe.name,
      x: probe.x,
      y: probe.y,
      kind: probe.kind || 'solid',
      actual,
      expected: Array.isArray(probe.expected) ? [...probe.expected] : null,
      tolerance: tol,
      maxDiff,
      pass,
    });
  }

  return {
    pass: reasons.length === 0,
    reasons,
    screenshot: {
      width: image.width,
      height: image.height,
      totalPixels,
      distinctColors,
      nonBlackPixels,
      nonBlackRatio: Math.round(nonBlackRatio * 1000000) / 1000000,
    },
    pixelProbes: probeResults,
  };
}

/**
 * Evaluate a captured probe object for zero-DOM UI evidence.
 * Combines `assertNoDomUiEvidence` and `runBrowserGate` zero-dom rules.
 */
export function evaluateZeroDom(probe) {
  const reasons = [];
  if (!isPlainObject(probe)) {
    return { pass: false, reasons: ['zero-DOM probe missing or not an object (fail-closed)'] };
  }
  const basic = assertNoDomUiEvidence({
    canvasCount: probe.canvasCount,
    visibleNonCanvas: probe.visibleNonCanvas,
    queryLog: probe.queryLog,
  });
  reasons.push(...basic.failures);

  if (probe.canvasId !== 'air-canvas') reasons.push(`canvasId must be "air-canvas", got ${JSON.stringify(probe.canvasId)}`);
  if (probe.canvasVisible !== true) reasons.push('screen canvas must be visible (canvasVisible=true)');
  if (probe.visibleCanvasCount !== 1) reasons.push(`visibleCanvasCount must be 1, got ${probe.visibleCanvasCount}`);
  if (probe.visibleNonCanvasCount !== 0) reasons.push(`visibleNonCanvasCount must be 0, got ${probe.visibleNonCanvasCount}`);
  if (!isPlainObject(probe.canvas)) reasons.push('probe.canvas descriptor missing');
  else {
    if (!(probe.canvas.width > 0 && probe.canvas.height > 0)) reasons.push('probe.canvas backing dimensions must be positive');
    if (!(probe.canvas.clientWidth > 0 && probe.canvas.clientHeight > 0)) reasons.push('probe.canvas client dimensions must be positive');
  }

  return { pass: reasons.length === 0, reasons: [...new Set(reasons)] };
}

/**
 * Evaluate diagnostics + render-run evidence (renderedRuns non-empty, no self-reported occluded).
 */
export function evaluateDiagnosticsAndRenderRuns(snapshot, options = {}) {
  const reasons = [];
  if (!isPlainObject(snapshot)) {
    return {
      pass: false,
      reasons: ['diagnostics snapshot missing (window.__audit undefined or not serialized; fail-closed)'],
      diagnostics: { ok: false, errors: ['missing snapshot'] },
      renderRuns: { pass: false, reasons: ['missing snapshot'] },
      summary: null,
    };
  }

  const diagCheck = checkDiagnosticsSnapshot(snapshot, { requireRenderedRuns: true });
  const baseContract = validateDiagnosticsSnapshot(snapshot);
  reasons.push(...baseContract.errors);
  reasons.push(...diagCheck.errors);

  if (snapshot.ready !== true) reasons.push('diagnostics.ready must be true');
  if (!(snapshot.frameCount >= (options.minFrameCount ?? 1))) {
    reasons.push(`diagnostics.frameCount ${snapshot.frameCount} below minimum ${options.minFrameCount ?? 1}`);
  }
  if (snapshot.error !== null && snapshot.error !== undefined) {
    reasons.push(`diagnostics.error is non-null: ${snapshot.error}`);
  }

  const renderGate = evaluateRenderRunGate(snapshot, { requireRenderedRuns: true });
  reasons.push(...renderGate.reasons.map((r) => `render-runs: ${r}`));

  // Explicit occluded check (defense in depth alongside contract validators).
  if (Array.isArray(snapshot.renderedRuns)) {
    snapshot.renderedRuns.forEach((run, i) => {
      if (isPlainObject(run) && ('occluded' in run || run.occluded === true)) {
        reasons.push(`renderedRuns[${i}] carries forbidden 'occluded' field`);
      }
    });
  }

  const runs = Array.isArray(snapshot.renderedRuns) ? snapshot.renderedRuns : [];
  return {
    pass: reasons.length === 0,
    reasons: [...new Set(reasons)],
    diagnostics: { ok: diagCheck.ok && baseContract.ok, errors: diagCheck.errors },
    renderRuns: renderGate,
    summary: {
      engine: snapshot.engine ?? null,
      ready: snapshot.ready ?? null,
      frameCount: snapshot.frameCount ?? null,
      layoutCount: snapshot.layoutCount ?? null,
      drawnBoxes: snapshot.drawnBoxes ?? null,
      drawnTextRuns: snapshot.drawnTextRuns ?? null,
      drawnGlyphs: snapshot.drawnGlyphs ?? null,
      drawCalls: snapshot.drawCalls ?? null,
      renderedRunCount: runs.length,
      textRunCount: runs.filter((r) => isPlainObject(r) && r.kind === 'text').length,
      boxRunCount: runs.filter((r) => isPlainObject(r) && r.kind === 'box').length,
    },
  };
}

/**
 * Extract hidden evidence payload from `--dump-dom` HTML or data attribute map (pure).
 * Looks for `data-air-demo-evidence="<base64>"` on the root element.
 */
export function extractHiddenEvidenceFromDom(domText) {
  if (typeof domText !== 'string' || domText.length === 0) {
    return { ok: false, reason: 'DOM text empty (fail-closed)', evidence: null };
  }
  const m = /data-air-demo-evidence="([^"]+)"/.exec(domText);
  if (!m) return { ok: false, reason: 'data-air-demo-evidence attribute not found in dumped DOM', evidence: null };
  try {
    const bytes = Uint8Array.from(Buffer.from(m[1], 'base64'));
    const text = new TextDecoder().decode(bytes);
    const evidence = JSON.parse(text);
    if (!isPlainObject(evidence)) return { ok: false, reason: 'decoded hidden evidence is not an object', evidence: null };
    return { ok: true, evidence, reason: null };
  } catch (err) {
    return { ok: false, reason: `failed decoding hidden evidence: ${err && err.message ? err.message : String(err)}`, evidence: null };
  }
}

/**
 * Top-level pure report builder: cross-checks direct gate calls with `runBrowserGate` over an
 * injected driver adapter, producing a deterministic report (no timestamps or random IDs).
 */
export async function buildDemoReport(captured, options = {}) {
  const cap = isPlainObject(captured) ? captured : {};
  const reasons = [];
  const failures = [];

  const chromePath = typeof cap.chromePath === 'string' && cap.chromePath ? cap.chromePath : null;
  if (!chromePath) {
    reasons.push('chromePath missing or unresolved (fail-closed)');
    failures.push('chrome-path');
  }

  const demoState = isPlainObject(cap.demoState) ? cap.demoState : null;
  if (!demoState || demoState.status !== 'ready' || demoState.ready !== true) {
    reasons.push(`demo state not ready: status=${demoState ? demoState.status : 'missing'} error=${demoState ? demoState.error : 'n/a'}`);
    failures.push('demo-state');
  }
  if (cap.timedOut === true) {
    reasons.push('runner timed out waiting for AIR1 frames / __airDemoReady (fail-closed)');
    failures.push('timeout');
  }

  const probe = isPlainObject(cap.probe) ? cap.probe : null;
  const zeroDom = evaluateZeroDom(probe);
  if (!zeroDom.pass) {
    reasons.push(...zeroDom.reasons.map((r) => `zero-dom: ${r}`));
    failures.push('zero-dom');
  }

  const diagnostics = probe && isPlainObject(probe.diagnostics) ? probe.diagnostics : null;
  const diagRender = evaluateDiagnosticsAndRenderRuns(diagnostics, { minFrameCount: options.minFrameCount ?? 1 });
  if (!diagRender.pass) {
    reasons.push(...diagRender.reasons.map((r) => `diagnostics: ${r}`));
    failures.push('diagnostics', 'render-runs');
  }

  const probes = Array.isArray(options.probes)
    ? options.probes
    : (demoState && Array.isArray(demoState.expectedProbes) ? demoState.expectedProbes : []);
  if (probes.length === 0) {
    reasons.push('expected pixel probes missing (fail-closed)');
    failures.push('pixel-probes');
  }
  const pixelEval = evaluateScreenshotPixels(cap.screenshotBytes, {
    width: (options.viewport && options.viewport.width) || DEFAULT_EXPECTED_VIEWPORT.width,
    height: (options.viewport && options.viewport.height) || DEFAULT_EXPECTED_VIEWPORT.height,
    probes,
  });
  if (!pixelEval.pass) {
    reasons.push(...pixelEval.reasons.map((r) => `pixel: ${r}`));
    failures.push('pixel');
  }

  const consoleMessages = Array.isArray(cap.consoleMessages) ? cap.consoleMessages : [];
  const pageErrors = Array.isArray(cap.pageErrors) ? cap.pageErrors : [];
  const consoleErrors = consoleMessages.filter((m) => (m && (m.type === 'error' || m.level === 'error')) || (typeof m === 'string' && /^error\b/i.test(m)));
  if (consoleErrors.length > 0) {
    reasons.push(`console errors reported: ${consoleErrors.length}`);
    failures.push('console');
  }
  if (pageErrors.length > 0) {
    reasons.push(`uncaught page errors reported: ${pageErrors.length}`);
    for (const errText of pageErrors.slice(0, 5)) {
      const text = typeof errText === 'string' ? errText : JSON.stringify(errText);
      reasons.push(`page-error: ${text.slice(0, 240)}`);
    }
    failures.push('page-errors');
  }

  // Run official air-gate browser-gate over a deterministic in-memory driver built from our captures.
  const expectedRuns = Array.isArray(options.expectedRuns)
    ? options.expectedRuns
    : (demoState && demoState.font && demoState.font.loaded && diagRender.summary
      ? collectExpectedTextFromDemoState(demoState)
      : undefined);

  let browserGateReport = null;
  if (probe) {
    browserGateReport = await runBrowserGate({
      driver: {
        evaluate: async () => probe,
        screenshotPng: async () => cap.screenshotBytes || new Uint8Array(),
        consoleMessages: async () => consoleMessages,
        errors: async () => pageErrors,
      },
      config: {
        canvasId: 'air-canvas',
        requireReady: true,
        requireRenderedRuns: true,
        minFrameCount: options.minFrameCount ?? 1,
        requireZeroConsoleErrors: true,
      },
      ...(Array.isArray(expectedRuns) && expectedRuns.length > 0 ? { expectedRuns } : {}),
    });
    if (browserGateReport.ok !== true) {
      const badGates = (browserGateReport.gates || []).filter((g) => g.pass !== true);
      for (const g of badGates) {
        if (g.status === 'skipped') continue;
        reasons.push(`browser-gate[${g.id}]: ${(g.reasons || []).join('; ')}`);
      }
      failures.push('browser-gate');
    }
  } else {
    reasons.push('probe missing so air-gate runBrowserGate could not run (fail-closed)');
    failures.push('browser-gate');
  }

  const pass = reasons.length === 0 && failures.length === 0;
  const report = {
    schema: DEMO_GATE_SCHEMA,
    pass,
    ok: pass,
    exitCode: pass ? 0 : 1,
    evidenceLayers: ['L1-local-headless-chrome-functional', 'non-perf-window', 'windowValid=false'],
    windowValid: false,
    perfClaim: false,
    chromePath,
    chromeVersion: typeof cap.chromeVersion === 'string' ? cap.chromeVersion : null,
    glInfo: (demoState && demoState.glInfo) || null,
    viewport: (demoState && demoState.viewport) || null,
    demoState: demoState
      ? {
          status: demoState.status,
          ready: demoState.ready,
          framesRendered: demoState.framesRendered ?? null,
          core: demoState.core && typeof demoState.core === 'object'
            ? {
                loaded: demoState.core.loaded === true,
                url: demoState.core.url ?? null,
                source: demoState.core.source ?? null,
                capabilities: demoState.core.capabilities ?? null,
              }
            : null,
          font: demoState.font
            ? { loaded: demoState.font.loaded === true, bytes: demoState.font.bytes ?? null, reason: demoState.font.reason ?? null }
            : null,
          canvasCountHint: demoState.canvasCountHint ?? null,
        }
      : null,
    zeroDom: {
      pass: zeroDom.pass,
      canvasCount: probe ? probe.canvasCount ?? null : null,
      visibleNonCanvasCount: probe ? probe.visibleNonCanvasCount ?? null : null,
      queryLogLength: probe && Array.isArray(probe.queryLog) ? probe.queryLog.length : null,
    },
    diagnostics: diagRender.summary,
    screenshot: pixelEval.screenshot,
    pixelProbes: pixelEval.pixelProbes,
    console: { errorCount: consoleErrors.length, pageErrorCount: pageErrors.length },
    browserGate: browserGateReport
      ? {
          ok: browserGateReport.ok,
          gates: (browserGateReport.gates || []).map((g) => ({ id: g.id, pass: g.pass, status: g.status })),
        }
      : null,
    failedChecks: [...new Set(failures)],
    reasons,
  };
  return report;
}

function collectExpectedTextFromDemoState(demoState) {
  const diag = demoState.diagnostics;
  if (diag && Array.isArray(diag.renderedRuns)) {
    return diag.renderedRuns
      .filter((r) => r && r.kind === 'text' && typeof r.text === 'string' && r.text.length > 0)
      .map((r) => r.text);
  }
  return [];
}
