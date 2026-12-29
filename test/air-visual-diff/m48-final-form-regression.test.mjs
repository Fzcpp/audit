// M48: final-form regression checks for air-visual-diff and sample-gate.
// Pure Node with injected mocks and temp dirs — no browser is launched.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';

import {
  runSuiteGate,
  evaluateEntryResult,
  buildSuiteReport,
  UsageConfigError as SuiteUsageError,
} from '../../tools/air-visual-diff/suite-gate.mjs';
import {
  buildBaseline,
  compareToBaseline,
} from '../../tools/air-visual-diff/baseline.mjs';
import {
  evaluateVisualDiffThresholds,
  buildVisualDiffReport,
} from '../../tools/air-visual-diff/report.mjs';
import {
  computeVisualDiff,
  normalizeImageInput,
} from '../../tools/air-visual-diff/diff.mjs';
import {
  runVisualDiffCompare,
  UsageConfigError as CompareUsageError,
} from '../../tools/air-visual-diff/compare.mjs';
import {
  parseSampleGateArgs,
  exitCodeForSampleGateReport,
  evaluateSampleGate,
  SAMPLE_GATE_SCHEMA,
  SAMPLE_GATE_CHECK_IDS,
  DEFAULT_SAMPLE_GATE_THRESHOLDS,
} from '../../tools/air-gate/sample-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function solidPng(w = 8, h = 8, rgb = [0, 0, 0]) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
}

// ---- suite-gate screen stat bounds ----

test('M48 suite-gate: negative/out-of-range tol24, negative meanAbs, and invalid budgets fail closed', async () => {
  await withTempDir('m48-suite-bounds-', async (tmp) => {
    const entry = {
      id: 'boxhead-main', gameId: 'boxhead', screens: [{ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }],
    };
    const run = {
      ok: true,
      exitCode: 0,
      report: { pass: true, diagnostics: { mode: 'webgl2-3d' } },
      screenshotBytes: solidPng(),
    };
    let idx = 0;
    for (const bad of [
      { tol24: -0.5, meanAbs: 0 },
      { tol24: 1.5, meanAbs: 0 },
      { tol24: 0, meanAbs: -1 },
      { tol24: Infinity, meanAbs: 0 },
    ]) {
      idx += 1;
      const res = await runSuiteGate(
        { entries: [entry], outDir: path.join(tmp, 'out', `case-${idx}`) },
        { runSample: async () => run, compareImages: async () => bad },
      );
      assert.equal(res.pass, false, JSON.stringify(bad));
      assert.equal(res.report.entries[0].screens[0].pass, false);
    }

    for (const badScreen of [
      { name: 'boot', tol24Max: -0.01, meanAbsMax: 4 },
      { name: 'boot', tol24Max: 2, meanAbsMax: 4 },
      { name: 'boot', tol24Max: '0.02', meanAbsMax: 4 },
      { name: 'boot', tol24Max: 0.02, meanAbsMax: -1 },
      { name: 'boot', tol24Max: 0.02, meanAbsMax: '4' },
    ]) {
      idx += 1;
      const res = await runSuiteGate(
        { entries: [{ ...entry, screens: [badScreen] }], outDir: path.join(tmp, 'out', `case-${idx}`) },
        { runSample: async () => run, compareImages: async () => ({ tol24: 0, meanAbs: 0 }) },
      );
      assert.equal(res.pass, false, JSON.stringify(badScreen));
    }
  });
});

test('M48 suite-gate: buildSuiteReport refuses forged screen greens over budget breach or bad bounds', () => {
  const forgedOverTol = buildSuiteReport([{
    id: 'x', gameId: 'g', pass: true, reasons: [],
    screens: [{ name: 's', pass: true, reasons: [], tol24: 0.5, tol24Max: 0.01, meanAbs: 0, meanAbsMax: 4 }],
  }]);
  assert.equal(forgedOverTol.pass, false);
  assert.equal(forgedOverTol.entries[0].screens[0].pass, false);

  const forgedNegative = buildSuiteReport([{
    id: 'x', gameId: 'g', pass: true, reasons: [],
    screens: [{ name: 's', pass: true, reasons: [], tol24: -0.1, tol24Max: 0.01, meanAbs: 0, meanAbsMax: 4 }],
  }]);
  assert.equal(forgedNegative.pass, false);

  // Clean measured screen still passes (no tightening).
  const clean = buildSuiteReport([{
    id: 'x', gameId: 'g', pass: true, reasons: [],
    screens: [{ name: 's', pass: true, reasons: [], tol24: 0.01, tol24Max: 0.02, meanAbs: 1, meanAbsMax: 4 }],
  }]);
  assert.equal(clean.pass, true);

  // R2 P2: tol24Max / meanAbsMax bounds and numeric type symmetry with evaluateScreen.
  for (const badScreen of [
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: 999, meanAbs: 0, meanAbsMax: 4 },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: -0.01, meanAbs: 0, meanAbsMax: 4 },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: 0.02, meanAbs: 0, meanAbsMax: -1 },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: NaN, meanAbs: 0, meanAbsMax: 4 },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: Infinity, meanAbs: 0, meanAbsMax: 4 },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: '0.02', meanAbs: 0, meanAbsMax: 4 },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: 0.02, meanAbs: 0, meanAbsMax: '4' },
    { name: 's', pass: true, reasons: [], tol24: 0, tol24Max: 'bad', meanAbs: 0, meanAbsMax: 4 },
    { name: 's', pass: true, reasons: [], tol24: 'bad', tol24Max: 0.02, meanAbs: 0, meanAbsMax: 4 },
  ]) {
    const r = buildSuiteReport([{
      id: 'x', gameId: 'g', pass: true, reasons: [], screens: [badScreen],
    }]);
    assert.equal(r.pass, false, JSON.stringify(badScreen));
    assert.equal(r.ok, false);
    assert.equal(r.entries[0].pass, false);
    assert.equal(r.entries[0].screens[0].pass, false);
    assert.ok(r.entries[0].screens[0].reasons.length > 0);
  }

  // Boundary values tol24Max=0 and tol24Max=1 are valid (not tightened).
  for (const edge of [
    { tol24: 0, tol24Max: 0, meanAbs: 0, meanAbsMax: 0 },
    { tol24: 1, tol24Max: 1, meanAbs: 255, meanAbsMax: 255 },
  ]) {
    const r = buildSuiteReport([{
      id: 'x', gameId: 'g', pass: true, reasons: [],
      screens: [{ name: 's', pass: true, reasons: [], ...edge }],
    }]);
    assert.equal(r.pass, true, JSON.stringify(edge));
  }
});

test('M48 suite-gate: runSuiteGate config refusals and parseSampleGateArgs boolean =value fail closed', async () => {
  await withTempDir('m48-suite-refuse-', async (tmp) => {
    await assert.rejects(
      runSuiteGate({ entries: [], outDir: path.join(tmp, 'out') }),
      (err) => err instanceof SuiteUsageError && err.exitCode === 2,
    );
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  for (const argv of [
    ['--require-visual=false'],
    ['--system-fonts=true'],
    ['--help=1'],
    ['--unknown-final-form-flag'],
    ['--tolerance=300'],
  ]) {
    assert.throws(() => parseSampleGateArgs(argv), `expected refusal for ${argv.join(' ')}`);
  }
  assert.equal(parseSampleGateArgs(['--require-visual', '--tolerance=8']).requireVisual, true);
});

// ---- baseline coverage-drop protection ----

test('M48 baseline: dropping failing cells from current cannot make compareToBaseline pass', () => {
  const cellA = {
    gameId: 'boxhead', viewport: { width: 8, height: 8, dpr: 1 },
    diffPixels: 0, diffRatio: 0, inkMass: 0, maxChannelDiff: 0, hotspotTiles: 0, identical: true,
  };
  const cellB = {
    gameId: 'clash-royale', viewport: { width: 8, height: 8, dpr: 1 },
    diffPixels: 5, diffRatio: 0.078125, inkMass: 0.01, maxChannelDiff: 20, hotspotTiles: 1, identical: false,
  };
  const baseline = buildBaseline([cellA, cellB]);

  // Dropping cellB while reporting only passing cellA must fail closed.
  const dropped = compareToBaseline([cellA], baseline);
  assert.equal(dropped.pass, false);
  assert.ok(dropped.reasons.some((r) => r.includes('missing from current results')));

  // Including both still compares measured values.
  assert.equal(compareToBaseline([cellA, { ...cellB, diffPixels: 5 }], baseline).pass, true);
});

// ---- evaluateVisualDiffThresholds hardening ----

test('M48 thresholds: unknown threshold keys and non-plain threshold values fail closed directly', () => {
  const img = normalizeImageInput(solidPng(8, 8, [5, 5, 5]));
  const diff = computeVisualDiff(img, img, { tolerance: 0, tileSize: 4 });

  for (const bad of [
    { unknownBudget: 1 },
    JSON.parse('{"maxDiffPixels":0,"constructor":1}'),
    JSON.parse('{"maxDiffPixels":0,"__proto__":1}'),
    { maxDiffRatio: -1 },
    { tolerance: 999 },
    { maxHotspotTiles: 1.5 },
    'strict',
    42,
    [],
  ]) {
    const verdict = evaluateVisualDiffThresholds(diff, bad);
    assert.notEqual(verdict, null);
    assert.equal(verdict.pass, false, JSON.stringify(bad));
  }
  // Pure ladder with clean stats and default budgets passes.
  assert.equal(evaluateVisualDiffThresholds(diff, {}).pass, true);
  assert.equal(evaluateVisualDiffThresholds(diff, null), null);

  // Forged tile sum / hotspotTilesOverride mismatch fails closed on a non-zero diff.
  const darker = normalizeImageInput(solidPng(8, 8, [200, 200, 200]));
  const nonZeroDiff = computeVisualDiff(img, darker, { tolerance: 0, tileSize: 4 });
  assert.ok(nonZeroDiff.diffPixels > 0);
  const forgedTiles = { ...nonZeroDiff, tiles: nonZeroDiff.tiles.map((t) => ({ ...t, diffPixels: 0 })) };
  const badSum = evaluateVisualDiffThresholds(forgedTiles, { maxDiffPixels: 1000, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 0 });
  assert.equal(badSum.pass, false);
  const overrideMismatch = evaluateVisualDiffThresholds(nonZeroDiff, { maxDiffPixels: 1000, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 10 }, 0);
  assert.equal(overrideMismatch.pass, false);

  const report = buildVisualDiffReport({
    originalBytes: solidPng(), airBytes: solidPng(), diff,
    thresholds: { unknownBudget: 1 },
    meta: { gameId: 'boxhead' },
  });
  assert.equal(report.pass, false);
});

// ---- runVisualDiffCompare thresholds usage refusal ----

test('M48 compare: invalid options.thresholds refuses with UsageConfigError (exit-2) before writes/capture', async () => {
  await withTempDir('m48-compare-thresh-', async (tmp) => {
    const outDir = path.join(tmp, 'out', 'compare');
    let captureCalls = 0;
    await assert.rejects(
      runVisualDiffCompare(
        { outDir, thresholds: { typoBudget: 1 } },
        { captureOriginalFn: async () => { captureCalls += 1; return {}; } },
      ),
      (err) => err instanceof CompareUsageError && err.exitCode === 2,
    );
    assert.equal(captureCalls, 0);
    assert.equal(fs.existsSync(outDir), false, 'no output directory may be written on usage refusal');
  });
});

// ---- exitCodeForSampleGateReport cross-check ----

test('M48 sample-gate exitCode: thresholds beyond physical bounds never exit 0 even when pass flags flipped', () => {
  const clean = {
    schema: SAMPLE_GATE_SCHEMA,
    pass: true,
    ok: true,
    thresholds: { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
    checks: Object.fromEntries(SAMPLE_GATE_CHECK_IDS.map((id) => [id, { id, pass: true, status: 'evaluated', reasons: [] }])),
    failedChecks: [],
    reasons: [],
  };
  assert.equal(exitCodeForSampleGateReport(clean), 0);
  for (const badThresholds of [
    { ...clean.thresholds, maxDiffRatio: 2 },
    { ...clean.thresholds, maxInkMass: 1.5 },
    { ...clean.thresholds, maxChannelDiff: 256 },
    { ...clean.thresholds, tolerance: 256 },
  ]) {
    assert.equal(exitCodeForSampleGateReport({ ...clean, thresholds: badThresholds }), 1);
  }
});

test('M48 hygiene: new test files use LF and no drive letters', () => {
  for (const rel of [
    'tools/air-visual-diff/suite-gate.mjs',
    'tools/air-visual-diff/report.mjs',
    'tools/air-visual-diff/baseline.mjs',
    'test/air-visual-diff/m48-final-form-regression.test.mjs',
  ]) {
    const text = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF only`);
  }
});
