import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { assertNoDomUiEvidence } from '../../tools/air-gate/render-run-check.mjs';
import { checkDiagnosticsSnapshot, validateDiagnosticsSnapshot } from '../../tools/air-gate/diagnostics-check.mjs';
import { evaluateRenderRunGate } from '../../tools/air-gate/render-run-check.mjs';
import {
  evaluateScreenshotPixels,
  evaluateZeroDom,
  evaluateDiagnosticsAndRenderRuns,
  extractHiddenEvidenceFromDom,
  buildDemoReport,
  stableStringify,
} from '../../tools/air-demo/eval.mjs';
import { buildExpectedPixelProbes, buildDemoHtml, DEMO_CSS_TEXTS } from '../../demo/air1-static/boot.mjs';
import { makePassingImage, createValidDiagnostics, makePassingProbe } from './fixtures.mjs';

const DEMO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../demo/air1-static');

function validPassingCapture() {
  const probes = buildExpectedPixelProbes();
  return {
    chromePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    chromeVersion: 'Chrome/Mocked',
    demoState: {
      status: 'ready',
      ready: true,
      framesRendered: 3,
      font: { loaded: false, reason: 'test' },
      glInfo: { version: 'WebGL 2.0 (Mock)' },
      viewport: { width: 800, height: 600, dpr: 1 },
      expectedProbes: probes,
    },
    probe: makePassingProbe(),
    screenshotBytes: encodePng(makePassingImage()),
    consoleMessages: [],
    pageErrors: [],
    timedOut: false,
  };
}

test('eval: valid synthetic capture passes buildDemoReport with all gates green and exitCode 0', async () => {
  const report = await buildDemoReport(validPassingCapture(), { probes: buildExpectedPixelProbes() });
  assert.equal(report.pass, true, `expected pass, got reasons: ${report.reasons.join('; ')}`);
  assert.equal(report.exitCode, 0);
  assert.equal(report.schema, 'air1-static-demo-gate/1');
  assert.equal(report.zeroDom.pass, true);
  assert.equal(report.diagnostics.renderedRunCount, 3);
  assert.ok(report.screenshot.distinctColors > 8);
  assert.ok(report.pixelProbes.every((p) => p.pass));
  assert.equal(report.browserGate.ok, true);
});

test('eval: report output is deterministic (no timestamps, byte-identical across builds)', async () => {
  const a = stableStringify(await buildDemoReport(validPassingCapture(), { probes: buildExpectedPixelProbes() }));
  const b = stableStringify(await buildDemoReport(validPassingCapture(), { probes: buildExpectedPixelProbes() }));
  assert.equal(a, b);
  assert.ok(!/"timestamp"|"startedAt"|"finishedAt"|"durationMs"/.test(a));
});

test('eval: blank uniform screenshot fails pixel evaluator (non-blank gate)', () => {
  const blank = { width: 800, height: 600, data: new Uint8ClampedArray(800 * 600 * 4).fill(18) };
  const res = evaluateScreenshotPixels(encodePng(blank), { probes: [] });
  assert.equal(res.pass, false);
  assert.match(res.reasons.join('\n'), /blank|nearly uniform/i);
});

test('eval: black or empty or corrupt screenshot bytes fail closed', () => {
  assert.equal(evaluateScreenshotPixels(null, { probes: [] }).pass, false);
  assert.equal(evaluateScreenshotPixels(new Uint8Array(0), { probes: [] }).pass, false);
  assert.equal(evaluateScreenshotPixels(Uint8Array.from([1, 2, 3, 4]), { probes: [] }).pass, false);

  const black = { width: 800, height: 600, data: new Uint8ClampedArray(800 * 600 * 4) };
  for (let i = 3; i < black.data.length; i += 4) black.data[i] = 255;
  const blackRes = evaluateScreenshotPixels(encodePng(black), { probes: [] });
  assert.equal(blackRes.pass, false);
  assert.match(blackRes.reasons.join('\n'), /non-black/);
});

test('eval: wrong screenshot dimensions fail closed', () => {
  const img = { width: 400, height: 300, data: new Uint8ClampedArray(400 * 300 * 4).fill(200) };
  const res = evaluateScreenshotPixels(encodePng(img), { width: 800, height: 600, probes: [] });
  assert.equal(res.pass, false);
  assert.match(res.reasons.join('\n'), /400x300/);
});

test('eval: wrong box color or broken clip at a probe coordinate fails pixel probe', () => {
  const img = makePassingImage();
  // Simulate clipping failure: child leaks into culled-left region (235, 260).
  const idx = (260 * img.width + 235) * 4;
  img.data[idx] = 0x9b;
  img.data[idx + 1] = 0x5d;
  img.data[idx + 2] = 0xe5;
  const res = evaluateScreenshotPixels(encodePng(img), { probes: buildExpectedPixelProbes() });
  assert.equal(res.pass, false);
  assert.match(res.reasons.join('\n'), /clip-child-overflow-culled-left/);
});

test('eval: zero-DOM passes clean evidence and fails visible non-canvas, 2 canvases, or queryLog', () => {
  const okProbe = makePassingProbe();
  assert.equal(evaluateZeroDom(okProbe).pass, true);
  assert.equal(assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: [], queryLog: [] }).pass, true);

  const withDiv = { ...okProbe, visibleNonCanvas: ['DIV#hud'], visibleNonCanvasCount: 1 };
  assert.equal(evaluateZeroDom(withDiv).pass, false);
  assert.equal(assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: ['DIV#hud'], queryLog: [] }).pass, false);

  const withTwoCanvas = { ...okProbe, canvasCount: 2 };
  assert.equal(evaluateZeroDom(withTwoCanvas).pass, false);

  const withQuery = { ...okProbe, queryLog: ['document.querySelector(".card")'] };
  assert.equal(evaluateZeroDom(withQuery).pass, false);

  const missingChannels = { canvasCount: 1 };
  assert.equal(evaluateZeroDom(missingChannels).pass, false);
  assert.equal(evaluateZeroDom(null).pass, false);
});

test('eval: diagnostics contract validators accept valid fixture and reject occluded / empty runs', () => {
  const valid = createValidDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(valid).ok, true);
  assert.equal(checkDiagnosticsSnapshot(valid).ok, true);
  assert.equal(evaluateDiagnosticsAndRenderRuns(valid).pass, true);
  assert.equal(evaluateRenderRunGate(valid, { requireRenderedRuns: true }).pass, true);

  const occluded = structuredClone(valid);
  occluded.renderedRuns[0].occluded = false;
  assert.equal(validateDiagnosticsSnapshot(occluded).ok, false, 'self-reported occluded (even false) is forbidden');
  assert.equal(evaluateDiagnosticsAndRenderRuns(occluded).pass, false);

  const occludedTrue = structuredClone(valid);
  occludedTrue.renderedRuns[1].occluded = true;
  assert.equal(evaluateDiagnosticsAndRenderRuns(occludedTrue).pass, false);

  const emptyRuns = structuredClone(valid);
  emptyRuns.renderedRuns = [];
  assert.equal(evaluateDiagnosticsAndRenderRuns(emptyRuns).pass, false);
  assert.equal(evaluateRenderRunGate(emptyRuns, { requireRenderedRuns: true }).pass, false);
});

test('eval: diagnostics rejects not-ready, error non-null, frameCount 0, and missing fields', () => {
  const notReady = createValidDiagnostics();
  notReady.ready = false;
  assert.equal(evaluateDiagnosticsAndRenderRuns(notReady).pass, false);

  const withErr = createValidDiagnostics();
  withErr.error = 'boom in draw';
  assert.equal(evaluateDiagnosticsAndRenderRuns(withErr).pass, false);

  const zeroFrames = createValidDiagnostics();
  zeroFrames.frameCount = 0;
  assert.equal(evaluateDiagnosticsAndRenderRuns(zeroFrames).pass, false);

  const missingTiming = createValidDiagnostics();
  delete missingTiming.lastFrame.frameMs;
  assert.equal(checkDiagnosticsSnapshot(missingTiming).ok, false);
  assert.equal(evaluateDiagnosticsAndRenderRuns(null).pass, false);
});

test('eval: fail-closed in buildDemoReport for occluded run, missing diagnostics, non-canvas DOM, timeout, missing chrome', async () => {
  // Occluded run
  const capOccluded = validPassingCapture();
  capOccluded.probe.diagnostics.renderedRuns[0].occluded = true;
  const rOcc = await buildDemoReport(capOccluded, { probes: buildExpectedPixelProbes() });
  assert.equal(rOcc.pass, false);
  assert.equal(rOcc.exitCode, 1);

  // Missing diagnostics
  const capNoDiag = validPassingCapture();
  capNoDiag.probe.diagnostics = null;
  capNoDiag.probe.diagnosticsPresent = false;
  const rNoDiag = await buildDemoReport(capNoDiag, { probes: buildExpectedPixelProbes() });
  assert.equal(rNoDiag.pass, false);
  assert.ok(rNoDiag.failedChecks.includes('diagnostics'));

  // Non-canvas DOM visible
  const capDom = validPassingCapture();
  capDom.probe.visibleNonCanvas = ['DIV#overlay'];
  capDom.probe.visibleNonCanvasCount = 1;
  const rDom = await buildDemoReport(capDom, { probes: buildExpectedPixelProbes() });
  assert.equal(rDom.pass, false);
  assert.ok(rDom.failedChecks.includes('zero-dom'));

  // Timeout
  const capTimeout = validPassingCapture();
  capTimeout.timedOut = true;
  const rTimeout = await buildDemoReport(capTimeout, { probes: buildExpectedPixelProbes() });
  assert.equal(rTimeout.pass, false);
  assert.ok(rTimeout.failedChecks.includes('timeout'));

  // Missing Chrome
  const capNoChrome = validPassingCapture();
  capNoChrome.chromePath = null;
  const rNoChrome = await buildDemoReport(capNoChrome, { probes: buildExpectedPixelProbes() });
  assert.equal(rNoChrome.pass, false);
  assert.ok(rNoChrome.failedChecks.includes('chrome-path'));
});

test('eval: console errors and page errors fail buildDemoReport closed', async () => {
  const capConsole = validPassingCapture();
  capConsole.consoleMessages = [{ type: 'error', text: 'WebGL warning/error' }];
  assert.equal((await buildDemoReport(capConsole, { probes: buildExpectedPixelProbes() })).pass, false);

  const capPageErr = validPassingCapture();
  capPageErr.pageErrors = ['Uncaught TypeError: undefined is not a function'];
  assert.equal((await buildDemoReport(capPageErr, { probes: buildExpectedPixelProbes() })).pass, false);
});

test('eval: extractHiddenEvidenceFromDom decodes base64 attribute from --dump-dom HTML and fails closed', () => {
  const payload = { schema: 'air1-static-demo/1', status: 'ready', ready: true };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const html = `<!doctype html><html lang="zh-CN" data-air-demo-state="ready" data-air-demo-evidence="${b64}"><body><canvas id="air-canvas"></canvas></body></html>`;
  const res = extractHiddenEvidenceFromDom(html);
  assert.equal(res.ok, true);
  assert.deepEqual(res.evidence, payload);

  assert.equal(extractHiddenEvidenceFromDom('').ok, false);
  assert.equal(extractHiddenEvidenceFromDom('<html><body></body></html>').ok, false);
  assert.equal(extractHiddenEvidenceFromDom('<html data-air-demo-evidence="!!!not-base64!!!"></html>').ok, false);
});

test('demo static files: index.html has only script in body; styles.css fills viewport; boot exports valid sample spec', () => {
  const html = fs.readFileSync(path.join(DEMO_DIR, 'index.html'), 'utf8').replace(/\r\n?/g, '\n');
  const bodyMatch = /<body>([\s\S]*?)<\/body>/.exec(html);
  assert.ok(bodyMatch, 'index.html must have <body>');
  const bodyInner = bodyMatch[1].trim();
  assert.match(bodyInner, /^<script type="module" src="\.\/boot\.mjs"><\/script>$/);
  assert.ok(!/<div|<span|<p|<h1|<button/i.test(html), 'index.html must not ship DOM UI nodes');
  assert.ok(!/<canvas/i.test(html), 'canvas#air-canvas is created by createBrowserHost, not hand-authored markup');

  const css = fs.readFileSync(path.join(DEMO_DIR, 'styles.css'), 'utf8').replace(/\r\n?/g, '\n');
  assert.match(css, /margin:\s*0/);
  assert.match(css, /overflow:\s*hidden/);
  assert.match(css, /canvas#air-canvas/);

  const noTextHtml = buildDemoHtml({ includeText: false });
  assert.match(noTextHtml, /linear-gradient\(90deg/);
  assert.match(noTextHtml, /overflow:hidden/);
  assert.match(noTextHtml, /border:8px solid/);
  assert.match(noTextHtml, /border-radius:16px/);
  assert.ok(Array.isArray(DEMO_CSS_TEXTS) && DEMO_CSS_TEXTS.length >= 1);
});
