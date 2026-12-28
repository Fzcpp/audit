// M575 sample-gate tests: pure evaluator combinations, threshold overrides,
// deterministic reporting, out/ path guards, and hermetic orchestration with
// fake capture/sample drivers (no Chrome is ever launched).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import {
  SAMPLE_GATE_SCHEMA,
  SAMPLE_GATE_CHECK_IDS,
  DEFAULT_SAMPLE_GATE_THRESHOLDS,
  UsageConfigError,
  evaluateSampleGate,
  exitCodeForSampleGateReport,
  resolveSampleGateThresholds,
  readPngDimensions,
  defaultSampleGateOutDir,
  resolveSampleGateOutputPaths,
  assertSampleGatePathsAllowed,
  parseSampleGateArgs,
  formatSampleGateHelp,
  runSampleGate,
} from '../../tools/air-gate/sample-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { computeVisualDiff } from '../../tools/air-visual-diff/diff.mjs';
import { stableStringify } from '../../tools/air-visual-diff/report.mjs';

const MODULE_SCRIPT = fileURLToPath(new URL('../../tools/air-gate/sample-gate.mjs', import.meta.url));

// ---- fixtures (local copies; never edited upstream) ----

function makeImage(width, height, pixelAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      const at = (y * width + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = a === undefined ? 255 : a;
    }
  }
  return { width, height, data };
}

function makeOriginalTiny() {
  return makeImage(8, 8, (x, y) => (
    (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255]
  ));
}

function makeAirTiny() {
  return makeImage(8, 8, (x, y) => {
    if (x === 5 && y === 5) return [255, 255, 255, 255];
    return (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255];
  });
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makePassingSampleReport(overrides = {}) {
  const airBytes = encodePng(makeAirTiny());
  return {
    schema: 'air-sample-runner/1',
    pass: true,
    ok: true,
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    windowValid: false,
    perfClaim: false,
    diagnostics: {
      present: true,
      mode: 'canvas2d',
      frameCount: 5,
      runtimeErrorCount: 0,
      webhostErrorCount: 0,
      scripts: { executed: 1, failed: 0, skipped: 0 },
      errorCount: 0,
      errors: [],
    },
    runtimeErrors: { count: 0, webhostErrorCount: 0, errors: [] },
    zeroDom: { pass: true, probe: null, reasons: [] },
    console: { consoleErrorCount: 0, pageErrorCount: 0, pass: true },
    screenshot: { present: true, byteLength: airBytes.byteLength },
    failedChecks: [],
    reasons: [],
    ...overrides,
  };
}

function makePassingInput(overrides = {}) {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  return {
    gameId: 'brick-breaker',
    sampleReport: makePassingSampleReport({
      screenshot: { present: true, byteLength: airBytes.byteLength },
    }),
    sampleExitCode: 0,
    originalBytes,
    airBytes,
    ...overrides,
  };
}

const LOOSE = { maxDiffPixels: 10, maxDiffRatio: 0.5, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 99 };

// 8x8 fixtures with `pixelCount` differing pixels across the 2x2 (tileSize 4)
// grid; returns a consistent computeVisualDiff result plus the PNG bytes.
function makeProvidedDiffFixture(pixelCount = 5) {
  const positions = [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]];
  const original = makeImage(8, 8, () => [0, 0, 0, 255]);
  const air = makeImage(8, 8, (x, y) => (
    positions.slice(0, pixelCount).some(([px, py]) => px === x && py === y)
      ? [255, 255, 255, 255]
      : [0, 0, 0, 255]
  ));
  const originalBytes = encodePng(original);
  const airBytes = encodePng(air);
  const diff = computeVisualDiff(originalBytes, airBytes, { tileSize: 4, topRegions: 8 });
  return { originalBytes, airBytes, diff };
}

// Standalone provided-diff evaluation (no screenshot bytes): the visual check
// is the subject, other checks fail closed on missing evidence as usual.
function evalVisualOnly(visualDiff, options = {}) {
  return evaluateSampleGate(
    { sampleReport: makePassingSampleReport(), visualDiff },
    { thresholds: LOOSE, ...options },
  );
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function runSampleGateCli(args) {
  const res = spawnSync(process.execPath, [MODULE_SCRIPT, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null };
}

// ---- pure evaluator ----

test('sample-gate: passing input with loose thresholds passes all checks', () => {
  const report = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(report.schema, SAMPLE_GATE_SCHEMA);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.pass, true);
  assert.equal(report.ok, true);
  assert.equal(report.gameId, 'brick-breaker');
  assert.deepEqual(report.failedChecks, []);
  assert.deepEqual(Object.keys(report.checks), [...SAMPLE_GATE_CHECK_IDS]);
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    assert.equal(report.checks[id].pass, true, `${id}: ${report.checks[id].reasons.join('; ')}`);
    assert.equal(report.checks[id].status, 'evaluated');
  }
  assert.equal(report.checks.sample.exitCode, 0);
  assert.equal(report.checks.sample.exitCodeInferred, false);
  assert.equal(report.checks.console.consoleErrorCount, 0);
  assert.equal(report.checks.runtime.runtimeErrorCount, 0);
  assert.equal(report.checks.visual.stats.diffPixels, 1);
  assert.equal(report.checks.visual.hotspot.hotspotTiles, 1);
  assert.equal(report.checks.screenshot.original.sha256, sha256Hex(encodePng(makeOriginalTiny())));
  assert.equal(exitCodeForSampleGateReport(report), 0);
});

test('sample-gate: strict defaults fail the visual check on a 1px diff but pass everything else', () => {
  const report = evaluateSampleGate(makePassingInput());
  assert.equal(report.pass, false);
  assert.deepEqual(report.failedChecks, ['visual']);
  assert.equal(exitCodeForSampleGateReport(report), 1);
  assert.ok(report.checks.visual.reasons.some((r) => r.includes('diffPixels')));
  assert.ok(report.reasons.some((r) => r.startsWith('visual:')));
});

test('sample-gate: identical screenshots pass even with strict defaults', () => {
  const originalBytes = encodePng(makeOriginalTiny());
  const report = evaluateSampleGate(makePassingInput({ airBytes: originalBytes, sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: originalBytes.byteLength } }) }));
  assert.equal(report.pass, true);
  assert.equal(report.checks.visual.stats.diffPixels, 0);
  assert.equal(report.checks.visual.hotspot.hotspotTiles, 0);
});

test('sample-gate: missing sample report fails closed everywhere except visual computation', () => {
  const input = makePassingInput();
  delete input.sampleReport;
  const report = evaluateSampleGate(input, { thresholds: LOOSE });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('sample'));
  assert.ok(report.failedChecks.includes('zero-dom'));
  assert.ok(report.failedChecks.includes('console'));
  assert.ok(report.failedChecks.includes('runtime'));
  assert.ok(report.failedChecks.includes('diagnostics'));
  assert.equal(report.checks.sample.reportPass, null);
  assert.equal(report.checks.visual.pass, true);
});

test('sample-gate: wrong-schema / pass=false / failedChecks reports fail the sample check', () => {
  const wrong = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ schema: 'other/9' }) }), { thresholds: LOOSE });
  assert.equal(wrong.checks.sample.pass, false);
  assert.ok(wrong.checks.sample.reasons.some((r) => r.includes('schema')));

  const failed = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ pass: false, failedChecks: ['zero-dom'] }) }), { thresholds: LOOSE });
  assert.equal(failed.checks.sample.pass, false);
  assert.ok(failed.checks.sample.reasons.some((r) => r.includes('pass')));
  assert.ok(failed.checks.sample.reasons.some((r) => r.includes('failedChecks')));

  const notArray = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ failedChecks: 'oops' }) }), { thresholds: LOOSE });
  assert.equal(notArray.checks.sample.pass, false);
});

test('sample-gate: exit code must be 0 and is inferred (flagged) only when omitted', () => {
  const nonzero = evaluateSampleGate(makePassingInput({ sampleExitCode: 1 }), { thresholds: LOOSE });
  assert.equal(nonzero.checks.sample.pass, false);
  assert.equal(nonzero.checks.sample.exitCode, 1);
  assert.equal(nonzero.checks.sample.exitCodeInferred, false);

  const inferred = evaluateSampleGate(makePassingInput({ sampleExitCode: undefined }), { thresholds: LOOSE });
  assert.equal(inferred.checks.sample.pass, true, inferred.checks.sample.reasons.join('; '));
  assert.equal(inferred.checks.sample.exitCodeInferred, true);
  assert.equal(inferred.checks.sample.exitCode, 0);

  const inferredFail = evaluateSampleGate(
    makePassingInput({ sampleExitCode: undefined, sampleReport: makePassingSampleReport({ pass: false }) }),
    { thresholds: LOOSE },
  );
  assert.equal(inferredFail.checks.sample.exitCode, 1);
  assert.equal(inferredFail.checks.sample.exitCodeInferred, true);

  const badType = evaluateSampleGate(makePassingInput({ sampleExitCode: '0' }), { thresholds: LOOSE });
  assert.equal(badType.checks.sample.pass, false);
});

test('sample-gate: gameId mismatch and invalid input gameId fail the sample check', () => {
  const mismatch = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ gameId: 'fruit-ninja' }) }), { thresholds: LOOSE });
  assert.equal(mismatch.checks.sample.pass, false);
  assert.ok(mismatch.checks.sample.reasons.some((r) => r.includes('mismatch')));

  const invalid = evaluateSampleGate(makePassingInput({ gameId: '../evil' }), { thresholds: LOOSE });
  assert.equal(invalid.checks.sample.pass, false);
  assert.ok(invalid.checks.sample.reasons.some((r) => r.includes('gameId')));

  const missing = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ gameId: undefined }) }), { thresholds: LOOSE });
  assert.equal(missing.checks.sample.pass, false);
});

test('sample-gate: zeroDom override cannot mask a failing report (AND semantics)', () => {
  const report = evaluateSampleGate(
    makePassingInput({ sampleReport: makePassingSampleReport({ zeroDom: { pass: false, reasons: ['visible-dom'] } }), zeroDomPass: true }),
    { thresholds: LOOSE },
  );
  assert.equal(report.checks['zero-dom'].pass, false);
  assert.ok(report.checks['zero-dom'].reasons.some((r) => r.includes('conflicts')));

  const agreeing = evaluateSampleGate(makePassingInput({ zeroDomPass: true }), { thresholds: LOOSE });
  assert.equal(agreeing.checks['zero-dom'].pass, true);

  const badType = evaluateSampleGate(makePassingInput({ zeroDomPass: 'yes' }), { thresholds: LOOSE });
  assert.equal(badType.checks['zero-dom'].pass, false);
});

test('sample-gate: console / page error counts must be measured zeroes; conflicts fail', () => {
  const loud = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ console: { consoleErrorCount: 2, pageErrorCount: 0, pass: false } }),
  }), { thresholds: LOOSE });
  assert.equal(loud.checks.console.pass, false);
  assert.equal(loud.checks.console.consoleErrorCount, 2);

  const pageErr = evaluateSampleGate(makePassingInput({ pageErrorCount: 1 }), { thresholds: LOOSE });
  assert.equal(pageErr.checks.console.pass, false);

  const conflict = evaluateSampleGate(makePassingInput({ consoleErrorCount: 0, sampleReport: makePassingSampleReport({ console: { consoleErrorCount: 3, pageErrorCount: 0, pass: false } }) }), { thresholds: LOOSE });
  assert.equal(conflict.checks.console.pass, false);
  assert.ok(conflict.checks.console.reasons.some((r) => r.includes('conflicts')));

  const missing = makePassingInput();
  missing.sampleReport = makePassingSampleReport({ console: undefined });
  const unmeasured = evaluateSampleGate(missing, { thresholds: LOOSE });
  assert.equal(unmeasured.checks.console.pass, false);
  assert.equal(unmeasured.checks.console.consoleErrorCount, null);

  const negative = evaluateSampleGate(makePassingInput({ consoleErrorCount: -1 }), { thresholds: LOOSE });
  assert.equal(negative.checks.console.pass, false);
});

test('sample-gate: runtime counts must be zero and mirror-consistent with diagnostics', () => {
  const loud = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      runtimeErrors: { count: 1, webhostErrorCount: 0, errors: [{ source: 'game', phase: 'frame', message: 'boom' }] },
      diagnostics: { ...makePassingSampleReport().diagnostics, runtimeErrorCount: 1 },
    }),
  }), { thresholds: LOOSE });
  assert.equal(loud.checks.runtime.pass, false);
  assert.ok(loud.checks.runtime.reasons.some((r) => r.includes('runtimeErrorCount')));

  const conflict = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, runtimeErrorCount: 7 },
    }),
  }), { thresholds: LOOSE });
  assert.equal(conflict.checks.runtime.pass, false);
  assert.ok(conflict.checks.runtime.reasons.some((r) => r.includes('conflicts')));

  const overlisted = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      runtimeErrors: { count: 0, webhostErrorCount: 0, errors: [{ message: 'x' }] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(overlisted.checks.runtime.pass, false);
  assert.ok(overlisted.checks.runtime.reasons.some((r) => r.includes('row')));

  const webhost = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      runtimeErrors: { count: 0, webhostErrorCount: 2, errors: [] },
      diagnostics: { ...makePassingSampleReport().diagnostics, webhostErrorCount: 2 },
    }),
  }), { thresholds: LOOSE });
  assert.equal(webhost.checks.runtime.pass, false);
});

test('sample-gate: diagnostics errors and failed scripts fail closed', () => {
  const withErrors = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, errorCount: 2, errors: ['a', 'b'] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(withErrors.checks.diagnostics.pass, false);
  assert.equal(withErrors.checks.diagnostics.errorCount, 2);

  const failedScripts = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, scripts: { executed: 3, failed: 1 } },
    }),
  }), { thresholds: LOOSE });
  assert.equal(failedScripts.checks.diagnostics.pass, false);
  assert.equal(failedScripts.checks.diagnostics.scriptsFailed, 1);

  const nullScripts = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, scripts: null },
    }),
  }), { thresholds: LOOSE });
  assert.equal(nullScripts.checks.diagnostics.pass, false);

  const noDiag = makePassingInput();
  noDiag.sampleReport = makePassingSampleReport({ diagnostics: undefined });
  const missing = evaluateSampleGate(noDiag, { thresholds: LOOSE });
  assert.equal(missing.checks.diagnostics.pass, false);
});

test('sample-gate: screenshot evidence digests, stale-length and inconsistency guards', () => {
  const staleReport = makePassingSampleReport({ screenshot: { present: true, byteLength: 12345 } });
  const stale = evaluateSampleGate(makePassingInput({ sampleReport: staleReport }), { thresholds: LOOSE });
  assert.equal(stale.checks.screenshot.pass, false);
  assert.ok(stale.checks.screenshot.reasons.some((r) => r.includes('does not match')));

  const absent = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ screenshot: { present: false, byteLength: 0 } }),
    airBytes: undefined,
  }), { thresholds: LOOSE });
  assert.equal(absent.checks.screenshot.pass, false);

  const badDigest = evaluateSampleGate(makePassingInput({
    originalBytes: undefined,
    originalScreenshot: { present: true, byteLength: 100, sha256: 'not-hex' },
  }), { thresholds: LOOSE });
  assert.equal(badDigest.checks.screenshot.pass, false);
  assert.ok(badDigest.checks.screenshot.reasons.some((r) => r.includes('sha256')));

  const emptyBytes = evaluateSampleGate(makePassingInput({ originalBytes: new Uint8Array(0) }), { thresholds: LOOSE });
  assert.equal(emptyBytes.checks.screenshot.pass, false);

  const summaryOnly = evaluateSampleGate(makePassingInput({
    originalBytes: undefined,
    airBytes: undefined,
    originalScreenshot: { present: true, byteLength: 999, sha256: sha256Hex(encodePng(makeOriginalTiny())) },
    airScreenshot: { present: true, byteLength: 888, sha256: sha256Hex(encodePng(makeAirTiny())) },
  }), { thresholds: LOOSE });
  assert.equal(summaryOnly.checks.screenshot.pass, true, summaryOnly.checks.screenshot.reasons.join('; '));
  assert.equal(summaryOnly.checks.screenshot.original.source, 'summary');
  assert.equal(summaryOnly.checks.visual.status, 'skipped');
});

test('sample-gate: visual check is skipped without pixels, partial bytes fail, requireVisual fails', () => {
  const noPixels = evaluateSampleGate(makePassingInput({ originalBytes: undefined, airBytes: undefined }), { thresholds: LOOSE });
  assert.equal(noPixels.checks.visual.status, 'skipped');
  assert.equal(noPixels.checks.visual.pass, true);
  // No screenshot evidence at all still fails the screenshot check closed;
  // only the visual check is skippable.
  assert.equal(noPixels.pass, false);
  assert.deepEqual(noPixels.failedChecks, ['screenshot']);

  const partial = evaluateSampleGate(makePassingInput({ airBytes: undefined }), { thresholds: LOOSE });
  assert.equal(partial.checks.visual.status, 'evaluated');
  assert.equal(partial.checks.visual.pass, false);
  assert.ok(partial.checks.visual.reasons.some((r) => r.includes('partial')));

  const required = evaluateSampleGate(makePassingInput({ originalBytes: undefined, airBytes: undefined }), { thresholds: LOOSE, requireVisual: true });
  assert.equal(required.checks.visual.pass, false);
  assert.ok(required.checks.visual.reasons.some((r) => r.includes('requireVisual')));
});

test('sample-gate: pixel + hotspot thresholds gate each axis independently', () => {
  const strictHotspot = evaluateSampleGate(makePassingInput(), {
    thresholds: { ...LOOSE, maxHotspotTiles: 0 },
  });
  assert.equal(strictHotspot.checks.visual.pass, false);
  assert.ok(strictHotspot.checks.visual.reasons.some((r) => r.includes('hotspot')));

  const strictDiff = evaluateSampleGate(makePassingInput(), {
    thresholds: { ...LOOSE, maxDiffPixels: 0 },
  });
  assert.equal(strictDiff.checks.visual.pass, false);
  assert.ok(strictDiff.checks.visual.reasons.some((r) => r.includes('diffPixels')));

  const atLimit = evaluateSampleGate(makePassingInput(), {
    thresholds: { maxDiffPixels: 1, maxDiffRatio: 1 / 64, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 1 },
  });
  assert.equal(atLimit.checks.visual.pass, true, atLimit.checks.visual.reasons.join('; '));

  const toleranceMasks = evaluateSampleGate(makePassingInput(), {
    thresholds: LOOSE,
    tolerance: 255,
  });
  assert.equal(toleranceMasks.checks.visual.stats.diffPixels, 0);
  assert.equal(toleranceMasks.checks.visual.pass, true);
});

test('sample-gate: threshold resolution merges sources, options win, unknown/negative fail closed', () => {
  const merged = resolveSampleGateThresholds(
    { thresholds: { maxDiffPixels: 5 }, maxInkMass: 0.25, tolerance: 3 },
    { pixelThresholds: { maxDiffPixels: 9 } },
  );
  assert.deepEqual(merged.problems, []);
  assert.equal(merged.thresholds.maxDiffPixels, 9);
  assert.equal(merged.thresholds.maxInkMass, 0.25);
  assert.equal(merged.thresholds.tolerance, 3);
  assert.equal(merged.thresholds.maxChannelDiff, DEFAULT_SAMPLE_GATE_THRESHOLDS.maxChannelDiff);

  const unknown = evaluateSampleGate(makePassingInput(), { thresholds: { bogusKey: 1 } });
  assert.equal(unknown.checks.visual.pass, false);
  assert.ok(unknown.checks.visual.reasons.some((r) => r.includes('unknown threshold')));

  const negative = evaluateSampleGate(makePassingInput(), { thresholds: { maxDiffPixels: -1 } });
  assert.equal(negative.checks.visual.pass, false);

  const nan = evaluateSampleGate(makePassingInput(), { thresholds: { maxDiffRatio: Number.NaN } });
  assert.equal(nan.checks.visual.pass, false);

  const badHotspot = evaluateSampleGate(makePassingInput(), { thresholds: { maxHotspotTiles: 1.5 } });
  assert.equal(badHotspot.checks.visual.pass, false);
  assert.ok(badHotspot.checks.visual.reasons.some((r) => r.includes('maxHotspotTiles')));

  const badTolerance = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE, tolerance: 300 });
  assert.equal(badTolerance.checks.visual.pass, false);
  assert.ok(badTolerance.checks.visual.reasons.some((r) => r.includes('tolerance')));
});

test('sample-gate: standalone provided visualDiff is validated, sanitized and capped', () => {
  const { diff } = makeProvidedDiffFixture(5);
  const provided = evaluateSampleGate(
    { sampleReport: makePassingSampleReport(), visualDiff: diff },
    { thresholds: LOOSE },
  );
  assert.equal(provided.checks.visual.source, 'provided');
  assert.equal(provided.checks.visual.pass, true, provided.checks.visual.reasons.join('; '));
  assert.equal(provided.checks.visual.stats.diffPixels, 5);
  assert.equal(provided.checks.visual.stats.tolerance, 0);
  assert.ok(provided.checks.visual.hotspot.topRegions.length <= 8);

  const wrongSize = evalVisualOnly({ ...diff, width: 999, height: 999 });
  assert.equal(wrongSize.checks.visual.pass, false);
  assert.ok(wrongSize.checks.visual.reasons.some((r) => r.includes('totalPixels')));

  const tampered = evalVisualOnly({ ...diff, diffPixels: 999999 });
  assert.equal(tampered.checks.visual.pass, false);

  const many = {
    ...diff,
    grid: { columns: 20, rows: 1, tileSize: 4 },
    tiles: Array.from({ length: 20 }, (_, i) => ({ index: i, diffPixels: i === 0 ? 5 : 0 })),
    topRegions: Array.from({ length: 20 }, (_, i) => ({ index: i, diffPixels: 5, evil: 'x' })),
  };
  const capped = evalVisualOnly(many);
  assert.equal(capped.checks.visual.pass, true, capped.checks.visual.reasons.join('; '));
  assert.equal(capped.checks.visual.hotspot.topRegions.length, 8);
  assert.equal(capped.checks.visual.hotspot.topRegions[0].evil, undefined);
});

test('sample-gate: evaluateSampleGate never throws on junk input and fails closed', () => {
  for (const junk of [undefined, null, 42, 'nope', [], { sampleReport: 7 }, { originalBytes: 'x', airBytes: {} }]) {
    const report = evaluateSampleGate(junk);
    assert.equal(report.schema, SAMPLE_GATE_SCHEMA);
    assert.equal(report.pass, false);
    assert.equal(report.failedChecks.length >= 1, true);
    assert.equal(exitCodeForSampleGateReport(report), 1);
  }
});

test('sample-gate: identical inputs stringify byte-identically (determinism)', () => {
  const a = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  const b = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(stableStringify(a), stableStringify(b));

  const reordered = makePassingInput();
  reordered.thresholds = { maxHotspotTiles: 99, maxInkMass: 1, maxChannelDiff: 255, maxDiffRatio: 0.5, maxDiffPixels: 10 };
  const c = evaluateSampleGate(reordered);
  const d = evaluateSampleGate({ ...makePassingInput(), thresholds: { maxHotspotTiles: 99, maxInkMass: 1, maxChannelDiff: 255, maxDiffRatio: 0.5, maxDiffPixels: 10 } });
  assert.equal(stableStringify(c), stableStringify(d));
});

test('sample-gate: exitCodeForSampleGateReport cross-checks pass/ok/checks', () => {
  const good = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(exitCodeForSampleGateReport(good), 0);
  assert.equal(exitCodeForSampleGateReport({ ...good, ok: false }), 1);
  assert.equal(exitCodeForSampleGateReport({ ...good, pass: false }), 1);
  assert.equal(exitCodeForSampleGateReport({ ...good, failedChecks: ['visual'] }), 1);
  assert.equal(exitCodeForSampleGateReport(null), 1);
  assert.equal(exitCodeForSampleGateReport('x'), 1);
  const missingCheck = { ...good, checks: { ...good.checks } };
  delete missingCheck.checks.console;
  assert.equal(exitCodeForSampleGateReport(missingCheck), 1);
});

test('sample-gate: readPngDimensions validates signature, IHDR and CRC', () => {
  assert.deepEqual(readPngDimensions(encodePng(makeOriginalTiny())), { width: 8, height: 8 });
  assert.throws(() => readPngDimensions(new Uint8Array([1, 2, 3])), /truncated/);
  const corrupted = new Uint8Array(encodePng(makeOriginalTiny()));
  corrupted[20] ^= 0xff;
  assert.throws(() => readPngDimensions(corrupted));
  assert.throws(() => readPngDimensions('nope'), /PNG bytes/);
});

test('sample-gate: linear hotspot accounting on 2048 tiles (anti-quadratic guard)', () => {
  const width = 512;
  const height = 1024;
  const original = makeImage(width, height, () => [0, 0, 0, 255]);
  const air = makeImage(width, height, (x, y) => {
    if ((x === 3 && y === 3) || (x === 300 && y === 700)) return [255, 255, 255, 255];
    return [0, 0, 0, 255];
  });
  const diff = computeVisualDiff(original, air, { tileSize: 16, topRegions: 8 });
  assert.equal(diff.tiles.length, 2048);
  assert.equal(diff.grid.columns * diff.grid.rows, 2048);
  assert.equal(diff.diffPixels, 2);

  const start = performance.now();
  const report = evalVisualOnly(diff, { thresholds: { ...LOOSE, maxHotspotTiles: 100000 } });
  const elapsed = performance.now() - start;
  assert.equal(report.checks.visual.pass, true, report.checks.visual.reasons.join('; '));
  assert.equal(report.checks.visual.hotspot.hotspotTiles, 2);
  assert.ok(elapsed < 250, `evaluation took ${elapsed.toFixed(1)}ms for 2048 tiles`);
});

// ---- paths / args ----

test('sample-gate: default out dir and output resolution live under out/air-sample-gate/<game>', () => {
  assert.ok(defaultSampleGateOutDir({ gameId: 'brick-breaker' }).endsWith(path.join('out', 'air-sample-gate', 'brick-breaker')));
  const paths = resolveSampleGateOutputPaths({ gameId: 'brick-breaker' });
  assert.equal(path.basename(paths.reportPath), 'report.json');
  assert.equal(path.basename(paths.originalOutPath), 'original.png');
  assert.equal(path.basename(paths.airOutPath), 'air.png');
  assert.ok(paths.sampleRunnerReportPath.endsWith(path.join('air-sample-runner', 'brick-breaker', 'report.json')));
  const custom = resolveSampleGateOutputPaths({ gameId: 'brick-breaker', outDir: 'C:/tmp/out/custom' });
  assert.equal(custom.reportPath, path.resolve('C:/tmp/out/custom/report.json'));
});

test('sample-gate: path guard refuses reports/, non-out, collisions and input aliasing', () => {
  assert.throws(
    () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/reports/gate' }),
    /reports/,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/REPORTS/gate' }),
    /reports/,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/somewhere' }),
    /outside an out\/|\/out\//,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/gate',
      reportPath: 'C:/x/out/gate/original.png',
    }),
    /colliding/,
  );
  const inputPath = 'C:/x/out/gate/original.png';
  assert.throws(
    () => assertSampleGatePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/gate',
      originalPath: inputPath,
      airPath: 'C:/x/out/gate/air.png',
      sampleReportPath: 'C:/x/out/gate/sample.json',
      reportPath: inputPath,
    }),
    /refusing to overwrite/,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/gate',
      airRunnerReportPath: 'C:/x/reports/runner.json',
    }),
    /reports/,
  );
});

test('sample-gate: parseSampleGateArgs covers flags, = forms, thresholds and rejects unknowns', () => {
  const opts = parseSampleGateArgs([
    '--game', 'fruit-ninja',
    '--out-dir=out/custom',
    '--tolerance', '4',
    '--tile-size', '32',
    '--max-diff-pixels', '10',
    '--max-hotspot-tiles=2',
    '--require-visual',
    '--original', 'a.png',
    '--sample-report', 'r.json',
    '--width', '800',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.outDir, 'out/custom');
  assert.equal(opts.tolerance, 4);
  assert.equal(opts.tileSize, 32);
  assert.deepEqual(opts.thresholds, { maxDiffPixels: 10, maxHotspotTiles: 2 });
  assert.equal(opts.requireVisual, true);
  assert.equal(opts.originalPath, 'a.png');
  assert.equal(opts.width, 800);
  assert.throws(() => parseSampleGateArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseSampleGateArgs(['--game']), /missing value/);
  assert.ok(formatSampleGateHelp().includes('--max-hotspot-tiles'));
});

// ---- orchestration (fake drivers, no Chrome) ----

function makeFakeCaptures(overrides = {}) {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  const captureOriginalFn = async () => ({
    ok: true,
    screenshotBytes: originalBytes,
    url: 'http://127.0.0.1:0/',
    entryFile: '/fake/site/index.html',
    chromeVersion: 'Chrome/159.0',
    consoleMessages: [],
    pageErrors: [],
    timedOut: false,
    error: null,
    ...(overrides.original || {}),
  });
  const captureAirFn = async () => ({
    ok: true,
    exitCode: 0,
    screenshotBytes: airBytes,
    screenshotPath: '/fake/out/air-sample-runner/brick-breaker/screenshot.png',
    reportPath: '/fake/out/air-sample-runner/brick-breaker/report.json',
    report: makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }),
    error: null,
    ...(overrides.air || {}),
  });
  return { captureOriginalFn, captureAirFn, originalBytes, airBytes };
}

test('sample-gate: capture mode with fake drivers writes gate report + screenshots under out/', async () => {
  await withTempDir('air-sample-gate-cap-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    const fakes = makeFakeCaptures();
    const result = await runSampleGate(
      { gameId: 'brick-breaker', outDir, thresholds: LOOSE },
      fakes,
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.checks.sample.exitCodeInferred, false);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.readFileSync(result.outPaths.originalOutPath).equals(fakes.originalBytes), true);
    assert.equal(fs.readFileSync(result.outPaths.airOutPath).equals(fakes.airBytes), true);
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.schema, SAMPLE_GATE_SCHEMA);
    assert.equal(written.checks.visual.stats.diffPixels, 1);
  });
});

test('sample-gate: capture mode fails closed (exit 1, report written, no stale PNGs) on bad captures', async () => {
  await withTempDir('air-sample-gate-fail-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'original.png'), encodePng(makeOriginalTiny()));
    fs.writeFileSync(path.join(outDir, 'air.png'), encodePng(makeAirTiny()));

    const fakes = makeFakeCaptures({
      original: { ok: false, screenshotBytes: null, error: 'boom' },
      air: { ok: false, exitCode: 1, screenshotBytes: null, error: 'runner boom', report: makePassingSampleReport({ pass: false }) },
    });
    const result = await runSampleGate({ gameId: 'brick-breaker', outDir }, fakes);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.ok(result.report.reasons.some((r) => r.includes('original capture failed')));
    assert.ok(result.report.reasons.some((r) => r.includes('air sample failed')));
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.airOutPath), false);
  });
});

test('sample-gate: offline mode diffs existing PNGs + sample report and never touches inputs', async () => {
  await withTempDir('air-sample-gate-off-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    const sampleReportPath = path.join(fixturesDir, 'sample.json');
    const originalBytes = encodePng(makeOriginalTiny());
    const airBytes = encodePng(makeAirTiny());
    fs.writeFileSync(originalPath, originalBytes);
    fs.writeFileSync(airPath, airBytes);
    fs.writeFileSync(sampleReportPath, JSON.stringify(makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }), null, 2));

    const outDir = path.join(tmpDir, 'out', 'gate');
    const result = await runSampleGate({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      sampleReportPath,
      outDir,
      thresholds: LOOSE,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), false);
    assert.equal(fs.readFileSync(originalPath).equals(originalBytes), true);
    assert.equal(fs.readFileSync(airPath).equals(airBytes), true);
  });
});

test('sample-gate: incomplete offline trio and unreadable inputs are usage refusals', async () => {
  await withTempDir('air-sample-gate-use-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, originalPath: path.join(tmpDir, 'out', 'a.png') }),
      (err) => err instanceof UsageConfigError && /must be given together/.test(err.message),
    );
    await assert.rejects(
      () => runSampleGate({
        gameId: 'brick-breaker',
        outDir,
        originalPath: path.join(tmpDir, 'out', 'missing.png'),
        airPath: path.join(tmpDir, 'out', 'missing2.png'),
        sampleReportPath: path.join(tmpDir, 'out', 'missing.json'),
      }),
      (err) => err instanceof UsageConfigError && /unreadable/.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

test('sample-gate: invalid CLI thresholds are usage refusals before any capture', async () => {
  await withTempDir('air-sample-gate-thr-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    let captureCalled = false;
    const deps = {
      captureOriginalFn: async () => { captureCalled = true; return {}; },
      captureAirFn: async () => { captureCalled = true; return {}; },
    };
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, thresholds: { maxDiffPixels: -1 } }, deps),
      (err) => err instanceof UsageConfigError && /maxDiffPixels/.test(err.message),
    );
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, thresholds: { nope: 1 } }, deps),
      (err) => err instanceof UsageConfigError && /unknown threshold/.test(err.message),
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

// ---- CLI subprocess (exit codes; offline only, no Chrome) ----

test('sample-gate cli: offline pass exits 0 and usage refusals exit 2 with nothing written', async () => {
  await withTempDir('air-sample-gate-cli-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    const sampleReportPath = path.join(fixturesDir, 'sample.json');
    const airBytes = encodePng(makeAirTiny());
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, airBytes);
    fs.writeFileSync(sampleReportPath, JSON.stringify(makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }), null, 2));
    const outDir = path.join(tmpDir, 'out', 'gate');

    const ok = runSampleGateCli([
      '--original', originalPath, '--air', airPath, '--sample-report', sampleReportPath,
      '--out-dir', outDir,
      '--max-diff-pixels', '10', '--max-diff-ratio', '0.5', '--max-channel-diff', '255',
      '--max-ink-mass', '1', '--max-hotspot-tiles', '99',
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    const summary = JSON.parse(ok.stdout);
    assert.equal(summary.pass, true);
    assert.equal(summary.schema, SAMPLE_GATE_SCHEMA);
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(written.schema, SAMPLE_GATE_SCHEMA);
    assert.equal(written.checks.visual.stats.diffPixels, 1);

    // Strict thresholds -> gate FAIL exit 1, report still written.
    const strictOut = path.join(tmpDir, 'out', 'gate-strict');
    const fail = runSampleGateCli([
      '--original', originalPath, '--air', airPath, '--sample-report', sampleReportPath,
      '--out-dir', strictOut,
    ]);
    assert.equal(fail.status, 1, fail.stderr);
    const failReport = JSON.parse(fs.readFileSync(path.join(strictOut, 'report.json'), 'utf8'));
    assert.equal(failReport.pass, false);
    assert.deepEqual(failReport.failedChecks, ['visual']);

    const refusals = [
      { args: ['--bogus'], stderr: /unknown argument/ },
      { args: ['--out-dir', path.join(tmpDir, 'reports', 'gate')], stderr: /reports/ },
      { args: ['--original', originalPath, '--out-dir', outDir], stderr: /must be given together/ },
      { args: ['--max-diff-pixels', '-5', '--out-dir', outDir], stderr: /maxDiffPixels/ },
      { args: ['--width', '0', '--out-dir', outDir], stderr: /width must be a positive integer/ },
    ];
    for (const c of refusals) {
      const res = runSampleGateCli(c.args);
      assert.equal(res.status, 2, `args ${JSON.stringify(c.args)} -> ${res.status}, stderr=${res.stderr}`);
      assert.match(res.stderr, c.stderr);
    }
  });
});

// ---- review round 1 regressions (P1-1..P1-4, P2-1..P2-6) ----

test('sample-gate: non-string or blank path options are exit-2 refusals and never bypass output guards', async () => {
  await withTempDir('air-sample-gate-p11-', async (tmpDir) => {
    const escaped = path.join(tmpDir, 'reports', 'escaped.png');
    const outDir = path.join(tmpDir, 'out', 'gate');
    const fakes = makeFakeCaptures();
    let captureCalled = false;
    const deps = {
      captureOriginalFn: async (...args) => { captureCalled = true; return fakes.captureOriginalFn(...args); },
      captureAirFn: async (...args) => { captureCalled = true; return fakes.captureAirFn(...args); },
    };

    // P1-1 repro: non-string offline flags with originalOutPath under reports/.
    await assert.rejects(
      () => runSampleGate({
        gameId: 'brick-breaker',
        originalPath: 123,
        airPath: 456,
        sampleReportPath: 789,
        outDir,
        originalOutPath: escaped,
        thresholds: LOOSE,
      }, deps),
      (err) => err instanceof UsageConfigError && /non-blank string/.test(err.message),
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(escaped), false);
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);

    for (const bad of [
      { originalPath: 123 },
      { airPath: {} },
      { sampleReportPath: ['x'] },
      { originalPath: '   ' },
      { originalPath: true },
      { originalPath: 'a.png', airPath: 456, sampleReportPath: 'r.json' },
    ]) {
      await assert.rejects(
        () => runSampleGate({ gameId: 'brick-breaker', outDir, ...bad, thresholds: LOOSE }, deps),
        (err) => err instanceof UsageConfigError,
      );
    }
    assert.equal(captureCalled, false);

    // airRunnerReportPath is validated and guarded consistently.
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, airRunnerReportPath: 42, thresholds: LOOSE }, deps),
      (err) => err instanceof UsageConfigError && /airRunnerReportPath/.test(err.message),
    );
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, airRunnerReportPath: path.join(tmpDir, 'reports', 'runner.json'), thresholds: LOOSE }, deps),
      (err) => err instanceof UsageConfigError && /reports/.test(err.message),
    );
    assert.equal(captureCalled, false);

    // Direct guard API rejects non-string offline options as UsageConfigError.
    assert.throws(
      () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir, originalPath: 123 }),
      (err) => err instanceof UsageConfigError && /non-blank string/.test(err.message),
    );
    // Explicit airRunnerReportPath is guarded even in offline mode.
    assert.throws(
      () => assertSampleGatePathsAllowed({
        gameId: 'brick-breaker',
        outDir,
        originalPath: 'a.png',
        airPath: 'b.png',
        sampleReportPath: 'c.json',
        airRunnerReportPath: path.join(tmpDir, 'reports', 'runner.json'),
      }),
      (err) => err instanceof UsageConfigError && /reports/.test(err.message),
    );
    // Malformed output path options are UsageConfigError too.
    assert.throws(
      () => resolveSampleGateOutputPaths({ gameId: 'brick-breaker', outDir: 123 }),
      (err) => err instanceof UsageConfigError && /outDir/.test(err.message),
    );
  });
});

test('sample-gate: supplied bytes always drive the pixel diff and a conflicting provided visualDiff fails closed', () => {
  const originalBytes = encodePng(makeImage(8, 8, () => [0, 0, 0, 255]));
  const airBytes = encodePng(makeImage(8, 8, () => [255, 255, 255, 255]));
  const zeroDiff = {
    width: 8,
    height: 8,
    totalPixels: 64,
    countedPixels: 64,
    maskedPixels: 0,
    diffPixels: 0,
    diffRatio: 0,
    maxChannelDiff: 0,
    meanAbsDiff: 0,
    inkMass: 0,
    tolerance: 0,
    tileSize: 128,
    grid: { columns: 1, rows: 1, tileSize: 128 },
    tiles: [{ index: 0, diffPixels: 0 }],
    topRegions: [],
  };
  const report = evaluateSampleGate(makePassingInput({
    originalBytes,
    airBytes,
    visualDiff: zeroDiff,
    sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }),
  }));
  assert.equal(report.checks.visual.source, 'computed');
  assert.equal(report.checks.visual.stats.diffPixels, 64);
  assert.equal(report.checks.visual.pass, false);
  assert.ok(report.checks.visual.reasons.some((r) => r.includes('disagrees with computed')));
  assert.equal(report.failedChecks.includes('visual'), true);
  assert.equal(exitCodeForSampleGateReport(report), 1);

  // Without provided diff the same bytes fail closed from the computed diff.
  const plain = evaluateSampleGate(makePassingInput({
    originalBytes,
    airBytes,
    sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }),
  }));
  assert.equal(plain.checks.visual.source, 'computed');
  assert.equal(plain.checks.visual.stats.diffPixels, 64);
  assert.equal(plain.checks.visual.pass, false);

  // Matching provided diff is cross-checked and the computed verdict still governs.
  const { diff, originalBytes: originalFixture, airBytes: airFixture } = makeProvidedDiffFixture(5);
  const matching = evaluateSampleGate(makePassingInput({
    originalBytes: originalFixture,
    airBytes: airFixture,
    visualDiff: { ...diff },
    sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: airFixture.byteLength } }),
  }), { thresholds: LOOSE, tileSize: 4 });
  assert.equal(matching.checks.visual.source, 'computed');
  assert.equal(matching.checks.visual.pass, true, matching.checks.visual.reasons.join('; '));
  assert.equal(matching.pass, true, matching.reasons.join('; '));
  assert.equal(matching.checks.visual.stats.tolerance, 0);
  assert.equal(matching.checks.visual.hotspot.hotspotTiles, 2);

  // Header-only 33-byte stubs: the computed diff cannot decode them, so a
  // provided diff can no longer mask them into a pass.
  const stubOriginal = originalBytes.slice(0, 33);
  const stubAir = airBytes.slice(0, 33);
  const stubReport = evaluateSampleGate(makePassingInput({
    originalBytes: stubOriginal,
    airBytes: stubAir,
    visualDiff: zeroDiff,
    sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: stubAir.byteLength } }),
  }), { thresholds: LOOSE });
  assert.equal(stubReport.checks.screenshot.pass, true, stubReport.checks.screenshot.reasons.join('; '));
  assert.equal(stubReport.checks.visual.pass, false);
  assert.ok(stubReport.checks.visual.reasons.some((r) => r.includes('visual diff computation failed')));
  assert.equal(exitCodeForSampleGateReport(stubReport), 1);
});

test('sample-gate: hotspot budget fails closed on missing, non-array or malformed provided tiles', () => {
  const { diff } = makeProvidedDiffFixture(5);
  assert.equal(diff.diffPixels, 5);
  assert.equal(diff.tiles.length, 4);
  const strictHotspot = { thresholds: { ...LOOSE, maxHotspotTiles: 0 } };

  for (const badTiles of [undefined, 'not-array', []]) {
    const provided = { ...diff };
    if (badTiles === undefined) delete provided.tiles;
    else provided.tiles = badTiles;
    const report = evalVisualOnly(provided, strictHotspot);
    assert.equal(report.checks.visual.pass, false, `tiles=${String(badTiles)}`);
    assert.ok(report.checks.visual.reasons.some((r) => r.includes('tiles')));
  }

  for (const badValue of ['5', -3, null, Number.NaN, 1.5]) {
    const tiles = diff.tiles.map((tile) => ({ ...tile }));
    tiles[0].diffPixels = badValue;
    const report = evalVisualOnly({ ...diff, tiles }, strictHotspot);
    assert.equal(report.checks.visual.pass, false, `tile diffPixels=${String(badValue)}`);
    assert.ok(report.checks.visual.reasons.some((r) => r.includes('tiles[0].diffPixels')));
  }

  // Tile hotspot count really feeds the budget: 2 hotspots in the fixture.
  const overBudget = evalVisualOnly(diff, { thresholds: { ...LOOSE, maxHotspotTiles: 1 } });
  assert.equal(overBudget.checks.visual.pass, false);
  assert.equal(overBudget.checks.visual.hotspot.hotspotTiles, 2);
  assert.ok(overBudget.checks.visual.reasons.some((r) => r.includes('hotspot tiles 2 exceeds maxHotspotTiles 1')));

  const atBudget = evalVisualOnly(diff, { thresholds: { ...LOOSE, maxHotspotTiles: 2 } });
  assert.equal(atBudget.checks.visual.pass, true, atBudget.checks.visual.reasons.join('; '));

  // Tile diff sum must agree with diffPixels.
  const sumMismatch = evalVisualOnly({
    ...diff,
    tiles: diff.tiles.map((tile) => ({ ...tile, diffPixels: 1 })),
  });
  assert.equal(sumMismatch.checks.visual.pass, false);
  assert.ok(sumMismatch.checks.visual.reasons.some((r) => r.includes('disagrees with diffPixels')));
});

test('sample-gate: offline mode without gameId uses the sample report gameId (fruit-ninja API + CLI)', async () => {
  await withTempDir('air-sample-gate-fn-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    const sampleReportPath = path.join(fixturesDir, 'sample.json');
    const airBytes = encodePng(makeAirTiny());
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, airBytes);
    fs.writeFileSync(sampleReportPath, JSON.stringify(makePassingSampleReport({
      gameId: 'fruit-ninja',
      screenshot: { present: true, byteLength: airBytes.byteLength },
    }), null, 2));

    const outDir = path.join(tmpDir, 'out', 'gate');
    const result = await runSampleGate({ originalPath, airPath, sampleReportPath, outDir, thresholds: LOOSE });
    assert.equal(result.exitCode, 0);
    assert.equal(result.exitCode, exitCodeForSampleGateReport(result.report));
    assert.equal(result.report.pass, true, result.report.reasons.join('; '));
    assert.equal(result.report.gameId, 'fruit-ninja');
    assert.equal(result.report.checks.sample.gameId, 'fruit-ninja');
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.gameId, 'fruit-ninja');

    // Explicit mismatching gameId still fails closed (exit 1, report written).
    const mismatchOut = path.join(tmpDir, 'out', 'gate-mismatch');
    const mismatch = await runSampleGate({
      gameId: 'brick-breaker', originalPath, airPath, sampleReportPath, outDir: mismatchOut, thresholds: LOOSE,
    });
    assert.equal(mismatch.exitCode, 1);
    assert.equal(mismatch.report.checks.sample.pass, false);
    assert.ok(mismatch.report.checks.sample.reasons.some((r) => r.includes('gameId mismatch')));
    assert.equal(fs.existsSync(mismatch.outPaths.reportPath), true);

    // CLI without --game on a non-brick-breaker report exits 0.
    const cliOut = path.join(tmpDir, 'out', 'gate-cli');
    const cli = runSampleGateCli([
      '--original', originalPath, '--air', airPath, '--sample-report', sampleReportPath,
      '--out-dir', cliOut,
      '--max-diff-pixels', '10', '--max-diff-ratio', '0.5', '--max-channel-diff', '255',
      '--max-ink-mass', '1', '--max-hotspot-tiles', '99',
    ]);
    assert.equal(cli.status, 0, cli.stderr);
    const summary = JSON.parse(cli.stdout);
    assert.equal(summary.pass, true);
    assert.equal(summary.gameId, 'fruit-ninja');
    const cliWritten = JSON.parse(fs.readFileSync(path.join(cliOut, 'report.json'), 'utf8'));
    assert.equal(cliWritten.gameId, 'fruit-ninja');
    assert.equal(cliWritten.checks.sample.pass, true);
  });
});

test('sample-gate: overrides cannot substitute for missing report evidence; report.ok/reasons enforced', () => {
  const base = evaluateSampleGate(makePassingInput({ zeroDomPass: true }), { thresholds: LOOSE });
  assert.equal(base.pass, true, base.reasons.join('; '));

  const zeroDomReport = makePassingSampleReport();
  delete zeroDomReport.zeroDom;
  const noZeroDom = evaluateSampleGate(makePassingInput({ sampleReport: zeroDomReport, zeroDomPass: true }), { thresholds: LOOSE });
  assert.equal(noZeroDom.checks['zero-dom'].pass, false);
  assert.ok(noZeroDom.checks['zero-dom'].reasons.some((r) => r.includes('zeroDom')));
  assert.equal(exitCodeForSampleGateReport(noZeroDom), 1);

  const consoleReport = makePassingSampleReport();
  delete consoleReport.console;
  const noConsole = evaluateSampleGate(makePassingInput({
    sampleReport: consoleReport, consoleErrorCount: 0, pageErrorCount: 0,
  }), { thresholds: LOOSE });
  assert.equal(noConsole.checks.console.pass, false);
  assert.equal(exitCodeForSampleGateReport(noConsole), 1);

  const runtimeReport = makePassingSampleReport();
  delete runtimeReport.runtimeErrors;
  const noRuntime = evaluateSampleGate(makePassingInput({
    sampleReport: runtimeReport, runtimeErrorCount: 0, webhostErrorCount: 0,
  }), { thresholds: LOOSE });
  assert.equal(noRuntime.checks.runtime.pass, false);
  assert.equal(exitCodeForSampleGateReport(noRuntime), 1);

  const okFalse = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ ok: false }),
  }), { thresholds: LOOSE });
  assert.equal(okFalse.checks.sample.pass, false);
  assert.ok(okFalse.checks.sample.reasons.some((r) => r.includes('ok must be true')));
  assert.equal(exitCodeForSampleGateReport(okFalse), 1);

  const reasons = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ reasons: ['something failed'] }),
  }), { thresholds: LOOSE });
  assert.equal(reasons.checks.sample.pass, false);
  assert.ok(reasons.checks.sample.reasons.some((r) => r.includes('reasons non-empty')));
  assert.equal(exitCodeForSampleGateReport(reasons), 1);

  // M1412 strict hard gate: missing report.ok fails closed (previously accepted).
  const missingOk = makePassingSampleReport();
  delete missingOk.ok;
  const noOk = evaluateSampleGate(makePassingInput({ sampleReport: missingOk }), { thresholds: LOOSE });
  assert.equal(noOk.pass, false);
  assert.equal(noOk.checks.sample.pass, false);
  assert.ok(noOk.checks.sample.reasons.some((r) => r.includes('ok must be true')));
  assert.equal(exitCodeForSampleGateReport(noOk), 1);
});

test('sample-gate: screenshot summaries must agree with bytes and summary-only evidence needs sha256', () => {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  const airSha = sha256Hex(airBytes);
  const origSha = sha256Hex(originalBytes);
  const make = (over = {}) => makePassingInput({
    originalBytes,
    airBytes,
    sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }),
    ...over,
  });

  const ok = evaluateSampleGate(make({
    originalScreenshot: { present: true, byteLength: originalBytes.byteLength, sha256: origSha },
    airScreenshot: { present: true, byteLength: airBytes.byteLength, sha256: airSha },
  }), { thresholds: LOOSE });
  assert.equal(ok.checks.screenshot.pass, true, ok.checks.screenshot.reasons.join('; '));
  assert.equal(ok.pass, true, ok.reasons.join('; '));
  assert.equal(ok.checks.screenshot.air.source, 'bytes');

  const absentConflict = evaluateSampleGate(make({
    airScreenshot: { present: false, byteLength: 0 },
  }), { thresholds: LOOSE });
  assert.equal(absentConflict.checks.screenshot.pass, false);
  assert.ok(absentConflict.checks.screenshot.reasons.some((r) => r.includes('present=false conflicts with supplied bytes')));
  assert.equal(exitCodeForSampleGateReport(absentConflict), 1);

  const airShaConflict = evaluateSampleGate(make({
    airScreenshot: { present: true, byteLength: airBytes.byteLength, sha256: 'b'.repeat(64) },
  }), { thresholds: LOOSE });
  assert.equal(airShaConflict.checks.screenshot.pass, false);
  assert.ok(airShaConflict.checks.screenshot.reasons.some((r) => r.includes('conflicts with supplied bytes')));

  const origShaConflict = evaluateSampleGate(make({
    originalScreenshot: { present: true, byteLength: originalBytes.byteLength, sha256: 'c'.repeat(64) },
  }), { thresholds: LOOSE });
  assert.equal(origShaConflict.checks.screenshot.pass, false);
  assert.ok(origShaConflict.checks.screenshot.reasons.some((r) => r.includes('conflicts with supplied bytes')));

  const origLen = evaluateSampleGate(make({
    originalScreenshot: { present: true, byteLength: originalBytes.byteLength + 1, sha256: origSha },
  }), { thresholds: LOOSE });
  assert.equal(origLen.checks.screenshot.pass, false);
  assert.ok(origLen.checks.screenshot.reasons.some((r) => r.includes('byteLength')));

  // Summary-only evidence with present=true requires sha256.
  const noSha = evaluateSampleGate(makePassingInput({
    originalBytes: undefined,
    airBytes: undefined,
    originalScreenshot: { present: true, byteLength: 123 },
    airScreenshot: { present: true, byteLength: 456 },
  }), { thresholds: LOOSE });
  assert.equal(noSha.checks.screenshot.pass, false);
  assert.ok(noSha.checks.screenshot.reasons.some((r) => r.includes('requires sha256')));
  assert.equal(exitCodeForSampleGateReport(noSha), 1);

  // Summary-only present=false is never a passing screenshot evidence pair.
  const absentOnly = evaluateSampleGate(makePassingInput({
    originalBytes: undefined,
    airBytes: undefined,
    originalScreenshot: { present: false, byteLength: 0 },
    airScreenshot: { present: false, byteLength: 0 },
  }), { thresholds: LOOSE });
  assert.equal(absentOnly.checks.screenshot.pass, false);
  assert.ok(absentOnly.checks.screenshot.reasons.some((r) => r.includes('not present')));

  // Supplied-but-empty bytes never fall through to a trusted standalone visualDiff.
  const zeroBytes = evaluateSampleGate(makePassingInput({
    originalBytes: new Uint8Array(0),
    airBytes: new Uint8Array(0),
    visualDiff: makeProvidedDiffFixture(5).diff,
  }), { thresholds: LOOSE });
  assert.equal(zeroBytes.checks.visual.source, null);
  assert.equal(zeroBytes.checks.visual.pass, false);
  assert.ok(zeroBytes.checks.visual.reasons.some((r) => r.includes('empty or invalid')));
});

test('sample-gate: invalid threshold/grid/boundingBox values stay JSON-serializable', () => {
  const circular = { self: null };
  circular.self = circular;

  const bigReport = evaluateSampleGate(makePassingInput(), { thresholds: { maxDiffPixels: 1n } });
  assert.equal(bigReport.pass, false);
  assert.equal(bigReport.thresholds.maxDiffPixels, null);
  assert.doesNotThrow(() => JSON.stringify(bigReport));
  assert.doesNotThrow(() => stableStringify(bigReport));
  assert.equal(stableStringify(bigReport), stableStringify(evaluateSampleGate(makePassingInput(), { thresholds: { maxDiffPixels: 1n } })));

  const weird = evaluateSampleGate(makePassingInput(), {
    thresholds: {
      maxDiffPixels: Number.NaN,
      maxDiffRatio: Number.POSITIVE_INFINITY,
      maxInkMass: circular,
    },
    tolerance: Number.NaN,
  });
  assert.equal(weird.pass, false);
  assert.equal(weird.thresholds.maxDiffPixels, null);
  assert.equal(weird.thresholds.maxDiffRatio, null);
  assert.equal(weird.thresholds.maxInkMass, null);
  assert.equal(weird.thresholds.tolerance, null);
  assert.doesNotThrow(() => JSON.stringify(weird));
  assert.doesNotThrow(() => stableStringify(weird));

  const { diff } = makeProvidedDiffFixture(5);
  const weirdDiff = {
    ...diff,
    grid: { columns: 1n, rows: 2, tileSize: 4 },
    diffBoundingBox: { x: 1n, y: Number.NaN, width: 2, height: 2, minX: 0, minY: 0, maxX: 1n, maxY: 1, extra: circular },
  };
  const diffReport = evalVisualOnly(weirdDiff);
  assert.equal(diffReport.checks.visual.pass, false);
  assert.doesNotThrow(() => JSON.stringify(diffReport));
  assert.doesNotThrow(() => stableStringify(diffReport));
  if (diffReport.checks.visual.hotspot && diffReport.checks.visual.hotspot.grid) {
    assert.equal(diffReport.checks.visual.hotspot.grid.columns, null);
  }
});

test('sample-gate: provided pixel accounting, grid/tile counts and topRegions consistency fail closed', () => {
  const { diff } = makeProvidedDiffFixture(5);
  const checkFail = (provided) => {
    const report = evalVisualOnly(provided, { thresholds: { ...LOOSE, maxHotspotTiles: 99 } });
    assert.equal(report.checks.visual.pass, false, JSON.stringify(report.checks.visual.reasons));
    return report;
  };

  checkFail({ ...diff, maskedPixels: -10 });
  checkFail({ ...diff, maskedPixels: 1, countedPixels: 63 });
  checkFail({ ...diff, countedPixels: 65, maskedPixels: 0 });
  checkFail({ ...diff, totalPixels: 63, countedPixels: 63 });
  checkFail({ ...diff, grid: { columns: 2, rows: 2, tileSize: 4 }, tiles: diff.tiles.slice(0, 3) });
  checkFail({ ...diff, grid: { columns: 1, rows: 1, tileSize: 4 } });
  checkFail({ ...diff, tiles: diff.tiles.map((tile) => ({ ...tile, diffPixels: 1 })) });

  const emptyTop = checkFail({ ...diff, topRegions: [] });
  assert.ok(emptyTop.checks.visual.reasons.some((r) => r.includes('topRegions')));
  const badTop = checkFail({ ...diff, topRegions: 'nope' });
  assert.ok(badTop.checks.visual.reasons.some((r) => r.includes('topRegions')));
  const badTolerance = checkFail({ ...diff, tolerance: 4 });
  assert.ok(badTolerance.checks.visual.reasons.some((r) => r.includes('tolerance')));

  // Valid masked accounting from computeVisualDiff passes unchanged.
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  const masked = computeVisualDiff(originalBytes, airBytes, {
    tileSize: 4,
    topRegions: 8,
    maskRegions: [{ x: 0, y: 0, width: 1, height: 1 }],
  });
  assert.equal(masked.maskedPixels, 1);
  assert.equal(masked.countedPixels, 63);
  assert.equal(masked.diffPixels, 1);
  const maskedReport = evalVisualOnly(masked);
  assert.equal(maskedReport.checks.visual.pass, true, maskedReport.checks.visual.reasons.join('; '));
  assert.equal(maskedReport.checks.visual.stats.countedPixels, 63);
});

test('sample-gate: throwing capture drivers fail closed (exit 1, report written); guard errors are exit-2', async () => {
  await withTempDir('air-sample-gate-throw-', async (tmpDir) => {
    const fakes = makeFakeCaptures();

    const outDir1 = path.join(tmpDir, 'out', 'gate1');
    const airThrows = await runSampleGate(
      { gameId: 'brick-breaker', outDir: outDir1, thresholds: LOOSE },
      { captureOriginalFn: fakes.captureOriginalFn, captureAirFn: async () => { throw new Error('runner exploded'); } },
    );
    assert.equal(airThrows.exitCode, 1);
    assert.equal(airThrows.exitCode, exitCodeForSampleGateReport(airThrows.report));
    assert.equal(airThrows.report.pass, false);
    assert.ok(airThrows.report.reasons.some((r) => r.includes('runner exploded')));
    assert.equal(fs.existsSync(airThrows.outPaths.reportPath), true);
    assert.equal(fs.existsSync(airThrows.outPaths.airOutPath), false);
    const written = JSON.parse(fs.readFileSync(airThrows.outPaths.reportPath, 'utf8'));
    assert.equal(written.pass, false);
    assert.equal(exitCodeForSampleGateReport(written), 1);

    const outDir2 = path.join(tmpDir, 'out', 'gate2');
    const originalThrows = await runSampleGate(
      { gameId: 'brick-breaker', outDir: outDir2, thresholds: LOOSE },
      { captureOriginalFn: async () => { throw new Error('original driver died'); }, captureAirFn: fakes.captureAirFn },
    );
    assert.equal(originalThrows.exitCode, 1);
    assert.equal(originalThrows.report.pass, false);
    assert.ok(originalThrows.report.reasons.some((r) => r.includes('original driver died')));
    assert.equal(fs.existsSync(originalThrows.outPaths.reportPath), true);

    // Upstream path-guard error thrown from capture setup maps to exit-2 class.
    const outDir3 = path.join(tmpDir, 'out', 'gate3');
    await assert.rejects(
      () => runSampleGate(
        { gameId: 'brick-breaker', outDir: outDir3, thresholds: LOOSE },
        {
          captureOriginalFn: fakes.captureOriginalFn,
          captureAirFn: async () => { throw new Error('refusing to write sample output outside an out/ directory: C:/x'); },
        },
      ),
      (err) => err instanceof UsageConfigError && /refusing to write/.test(err.message),
    );
    assert.equal(fs.existsSync(outDir3), false);

    // Non-object deps is normalized to {}.
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    const sampleReportPath = path.join(fixturesDir, 'sample.json');
    const airBytes = encodePng(makeAirTiny());
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, airBytes);
    fs.writeFileSync(sampleReportPath, JSON.stringify(makePassingSampleReport({
      screenshot: { present: true, byteLength: airBytes.byteLength },
    })));
    const nullDeps = await runSampleGate({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      sampleReportPath,
      outDir: path.join(tmpDir, 'out', 'gate-offline'),
      thresholds: LOOSE,
    }, null);
    assert.equal(nullDeps.exitCode, 0);
    assert.equal(nullDeps.report.pass, true, nullDeps.report.reasons.join('; '));
  });
});

test('sample-gate: output-to-output hardlink collisions are refused before capture', async (t) => {
  await withTempDir('air-sample-gate-link-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    fs.mkdirSync(outDir, { recursive: true });
    const reportPath = path.join(outDir, 'report.json');
    const originalOut = path.join(outDir, 'original.png');
    fs.writeFileSync(reportPath, 'existing');
    try {
      fs.linkSync(reportPath, originalOut);
    } catch (err) {
      t.skip(`hardlinks unavailable on this filesystem: ${err.message}`);
      return;
    }
    const fakes = makeFakeCaptures();
    let captureCalled = false;
    await assert.rejects(
      () => runSampleGate(
        {
          gameId: 'brick-breaker',
          outDir,
          airRunnerReportPath: path.join(tmpDir, 'out', 'runner', 'report.json'),
          thresholds: LOOSE,
        },
        {
          captureOriginalFn: async (...args) => { captureCalled = true; return fakes.captureOriginalFn(...args); },
          captureAirFn: async (...args) => { captureCalled = true; return fakes.captureAirFn(...args); },
        },
      ),
      (err) => err instanceof UsageConfigError && /refusing to write colliding output paths/.test(err.message),
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.readFileSync(reportPath, 'utf8'), 'existing');

    // air.png hardlinked to original.png (output-to-output) is refused too.
    const outDir2 = path.join(tmpDir, 'out', 'gate2');
    fs.mkdirSync(outDir2, { recursive: true });
    const origOut2 = path.join(outDir2, 'original.png');
    const airOut2 = path.join(outDir2, 'air.png');
    fs.writeFileSync(origOut2, 'png');
    fs.linkSync(origOut2, airOut2);
    assert.throws(
      () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: outDir2 }),
      (err) => err instanceof UsageConfigError && /refusing to write colliding output paths/.test(err.message),
    );
  });
});

// ---- M1512 strict cross-checks (stepsTimedOut / fallback / checkpoints) ----

test('m1512 sample-gate: stepsTimedOut / screenshot fallback / metrics-less checkpoints fail closed', () => {
  const airLength = encodePng(makeAirTiny()).byteLength;

  const timedOut = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ stepsPass: true, stepsTimedOut: true }),
  }), { thresholds: LOOSE });
  assert.equal(timedOut.pass, false);
  assert.equal(timedOut.checks.sample.pass, false);
  assert.ok(timedOut.checks.sample.reasons.some((r) => r.includes('stepsTimedOut === true')));
  assert.equal(exitCodeForSampleGateReport(timedOut), 1);

  const malformedTimedOut = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ stepsTimedOut: 'yes' }),
  }), { thresholds: LOOSE });
  assert.equal(malformedTimedOut.pass, false);
  assert.ok(malformedTimedOut.checks.sample.reasons.some((r) => r.includes('stepsTimedOut must be a boolean')));

  const fallback = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      screenshot: { present: true, byteLength: airLength, errors: [], fallback: true },
    }),
  }), { thresholds: LOOSE });
  assert.equal(fallback.pass, false);
  assert.equal(fallback.checks.screenshot.pass, false);
  assert.ok(fallback.checks.screenshot.reasons.some((r) => r.includes('fallback === true')));

  const viaFallback = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      screenshot: { present: true, byteLength: airLength, errors: [], via: 'canvas-toDataURL' },
    }),
  }), { thresholds: LOOSE });
  assert.equal(viaFallback.pass, false);
  assert.equal(viaFallback.checks.screenshot.pass, false);
  assert.ok(viaFallback.checks.screenshot.reasons.some((r) => r.includes('fallback === true')));

  const badCheckpoint = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      checkpoints: [{
        name: 'hud',
        path: '/tmp/out/checkpoints/hud.png',
        byteLength: 10,
        via: 'cdp',
        metrics: { present: false },
      }],
    }),
  }), { thresholds: LOOSE });
  assert.equal(badCheckpoint.pass, false);
  assert.equal(badCheckpoint.checks.sample.pass, false);
  assert.ok(badCheckpoint.checks.sample.reasons.some((r) => r.includes('metrics.present === true')));

  // Clean strict step-bearing report with matching checkpoint metrics passes.
  const goodCheckpoint = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      stepsPass: true,
      stepsTimedOut: false,
      steps: { list: [{ index: 0, type: 'screenshot', ok: true }], count: 1, pass: true, timedOut: false },
      checkpoints: [{
        name: 'hud',
        path: '/tmp/out/checkpoints/hud.png',
        byteLength: 10,
        via: 'cdp',
        metrics: { present: true },
      }],
      screenshot: { present: true, byteLength: airLength, errors: [], via: 'cdp', fallback: false },
    }),
  }), { thresholds: LOOSE });
  assert.equal(goodCheckpoint.pass, true, goodCheckpoint.reasons.join('; '));
});

test('m1512 sample-gate: forged pass:true conflict and missing stepsPass fail (AND cross-check)', () => {
  const cleanBytes = encodePng(makeAirTiny());
  const baseReport = () => makePassingSampleReport({
    screenshot: { present: true, byteLength: cleanBytes.byteLength, errors: [] },
  });

  // Step-bearing report missing stepsPass fails even when pass:true.
  const missingStepsPass = {
    ...baseReport(),
    steps: { list: [{ index: 0, type: 'wait', ok: true }], count: 1, pass: true, timedOut: false },
  };
  const missingGate = evaluateSampleGate(makePassingInput({ sampleReport: missingStepsPass }), { thresholds: LOOSE });
  assert.equal(missingGate.pass, false);
  assert.equal(missingGate.checks.sample.pass, false);
  assert.ok(missingGate.checks.sample.reasons.some((r) => r.includes('stepsPass is not true')));
  assert.equal(exitCodeForSampleGateReport(missingGate), 1);

  // pass:true forged alongside stepsPass:false still fails the sample check.
  const stepsFalse = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ stepsPass: false }),
  }), { thresholds: LOOSE });
  assert.equal(stepsFalse.pass, false);
  assert.equal(stepsFalse.checks.sample.pass, false);
  assert.ok(stepsFalse.checks.sample.reasons.some((r) => r.includes('stepsPass === false')));

  // pass:true forged alongside non-empty screenshot.errors still fails the screenshot check.
  const shotErrors = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      screenshot: {
        present: true,
        byteLength: cleanBytes.byteLength,
        errors: ['stage settle failed: CDP Runtime.evaluate timed out after 40000ms'],
      },
    }),
  }), { thresholds: LOOSE });
  assert.equal(shotErrors.pass, false);
  assert.equal(shotErrors.checks.screenshot.pass, false);
  assert.ok(shotErrors.checks.screenshot.reasons.some((r) => r.includes('screenshot.errors non-empty')));

  // Legacy fixture with no steps fields and no stepsPass still passes.
  const legacyGate = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(legacyGate.pass, true, legacyGate.reasons.join('; '));
});
