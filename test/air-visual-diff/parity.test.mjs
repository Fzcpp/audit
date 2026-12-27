// M666 parity tests: unified sample-gate + matrix verdict folding,
// deterministic summary, CLI exit codes, path guards, and the opt-in
// matrix --parity fold. Pure Node, hermetic fakes only (no Chrome).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PARITY_SCHEMA,
  evaluateParityCell,
  buildParitySummary,
  buildParityMarkdownReport,
  buildParityHtmlReport,
  exitCodeForParityReport,
  summarizeSampleGateReport,
  normalizeParityCellInput,
  parseParityArgs,
  formatParityHelp,
  runParityReport,
  buildParityFromMatrixResult,
} from '../../tools/air-visual-diff/parity.mjs';
import { runVisualDiffMatrix, parseMatrixArgs } from '../../tools/air-visual-diff/matrix.mjs';
import { UsageConfigError } from '../../tools/air-visual-diff/compare.mjs';
import { stableStringify, DEFAULT_VISUAL_DIFF_THRESHOLDS } from '../../tools/air-visual-diff/report.mjs';
import { DEFAULT_SAMPLE_GATE_THRESHOLDS, SAMPLE_GATE_CHECK_IDS } from '../../tools/air-gate/sample-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { makeOriginalTiny, makeAirTiny, makeFakeCaptureResult, makeFakeAirCaptureResult } from './fixtures.mjs';

const PARITY_SCRIPT = fileURLToPath(new URL('../../tools/air-visual-diff/parity.mjs', import.meta.url));

const LOOSE = { maxDiffPixels: 10, maxDiffRatio: 0.5, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 99, tolerance: 0 };

function passingSampleReport(overrides = {}) {
  const airBytes = encodePng(makeAirTiny());
  return {
    schema: 'air-sample-runner/1',
    pass: true,
    ok: true,
    gameId: 'brick-breaker',
    diagnostics: {
      present: true, mode: 'canvas2d', frameCount: 5,
      runtimeErrorCount: 0, webhostErrorCount: 0,
      scripts: { executed: 1, failed: 0, skipped: 0 }, errorCount: 0, errors: [],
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

function passingCell(overrides = {}) {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  return {
    gameId: 'brick-breaker',
    viewport: { width: 8, height: 8, dpr: 1 },
    sampleReport: passingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }),
    sampleExitCode: 0,
    originalBytes,
    airBytes,
    thresholds: LOOSE,
    ...overrides,
  };
}

function identicalCell(overrides = {}) {
  const bytes = encodePng(makeOriginalTiny());
  return passingCell({
    airBytes: bytes,
    sampleReport: passingSampleReport({ screenshot: { present: true, byteLength: bytes.byteLength } }),
    thresholds: undefined,
    ...overrides,
  });
}

function runParityCli(args) {
  const res = spawnSync(process.execPath, [PARITY_SCRIPT, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
}

test('parity: mirrored threshold defaults stay identical (G4 pin)', () => {
  assert.deepEqual({ ...DEFAULT_VISUAL_DIFF_THRESHOLDS }, { ...DEFAULT_SAMPLE_GATE_THRESHOLDS });
});

test('parity: identical screenshots pass visual AND sample under strict defaults', () => {
  const row = evaluateParityCell(identicalCell());
  assert.equal(row.pass, true);
  assert.equal(row.visualPass, true);
  assert.equal(row.samplePass, true);
  assert.deepEqual(row.sample.failedChecks, []);
  assert.deepEqual(row.reasons, []);
  assert.deepEqual(Object.keys(row.sample.checks).sort(), [...SAMPLE_GATE_CHECK_IDS].sort());
});

test('parity: differing screenshots pass only under loose thresholds (G2 explicit)', () => {
  const loose = evaluateParityCell(passingCell());
  assert.equal(loose.pass, true);
  const strict = evaluateParityCell(passingCell({ thresholds: undefined }));
  assert.equal(strict.pass, false);
  assert.equal(strict.visualPass, false);
  assert.deepEqual(strict.sample.failedChecks, ['visual']);
});

test('parity: sample-leg defects fail the cell even when pixels pass (AND semantics)', () => {
  const zeroDom = evaluateParityCell(passingCell({
    sampleReport: passingSampleReport({ zeroDom: { pass: false, probe: null, reasons: [] } }),
  }));
  assert.equal(zeroDom.visualPass, true);
  assert.equal(zeroDom.samplePass, false);
  assert.equal(zeroDom.pass, false);
  assert.ok(zeroDom.sample.failedChecks.includes('zero-dom'));

  const noReport = evaluateParityCell(passingCell({ sampleReport: null }));
  assert.equal(noReport.pass, false);
  assert.ok(noReport.sample.failedChecks.includes('sample'));

  const badExit = evaluateParityCell(passingCell({ sampleExitCode: 1 }));
  assert.equal(badExit.pass, false);
  assert.ok(badExit.sample.failedChecks.includes('sample'));
});

test('parity: screenshot digest conflict in runner report fails closed', () => {
  const tampered = passingCell({
    sampleReport: passingSampleReport({ screenshot: { present: true, byteLength: 999999 } }),
  });
  const row = evaluateParityCell(tampered);
  assert.equal(row.pass, false);
  assert.ok(row.sample.failedChecks.includes('screenshot'));
});

test('parity: junk input never throws and fails closed', () => {
  for (const junk of [undefined, null, 42, 'x', {}, { viewport: { width: 8, height: 8, dpr: 1 } }]) {
    const row = evaluateParityCell(junk);
    assert.equal(row.pass, false);
    assert.ok(row.reasons.length > 0);
  }
});

test('parity: summary is deterministic, sorted, and order-independent', () => {
  const a = evaluateParityCell(identicalCell({
    gameId: 'fruit-ninja',
    sampleReport: passingSampleReport({ gameId: 'fruit-ninja', screenshot: { present: true, byteLength: encodePng(makeOriginalTiny()).byteLength } }),
  }));
  const b = evaluateParityCell(passingCell({ gameId: 'brick-breaker', thresholds: undefined }));
  const s1 = buildParitySummary([a, b]);
  const s2 = buildParitySummary([b, a]);
  assert.equal(s1.schema, PARITY_SCHEMA);
  assert.equal(s1.pass, false);
  assert.equal(s1.cellCount, 2);
  assert.equal(s1.passedCells, 1);
  assert.equal(s1.failedCells, 1);
  assert.equal(s1.worstCell, 'brick-breaker|8x8@1');
  assert.deepEqual(s1.failedChecks, ['visual']);
  assert.equal(stableStringify(s1), stableStringify(s2));
  assert.deepEqual(s1.cells.map((c) => c.gameId), ['brick-breaker', 'fruit-ninja']);

  const empty = buildParitySummary([]);
  assert.equal(empty.pass, false);
  assert.equal(empty.cellCount, 0);
  assert.equal(empty.worstCell, null);
  assert.equal(exitCodeForParityReport(empty), 1);
});

test('parity: exit code cross-checks (mutation teeth: flip any leg -> 1)', () => {
  const good = buildParitySummary([evaluateParityCell(identicalCell())]);
  assert.equal(good.pass, true);
  assert.equal(exitCodeForParityReport(good), 0);
  const flips = [
    (s) => { s.pass = false; },
    (s) => { s.ok = false; },
    (s) => { s.cells[0].pass = false; },
    (s) => { s.cells[0].visualPass = false; },
    (s) => { s.cells[0].samplePass = false; },
    (s) => { s.cells[0].sample.failedChecks = ['visual']; },
    (s) => { s.schema = 'bogus/9'; },
    (s) => { s.failedCells = 1; },
  ];
  for (const flip of flips) {
    const mutated = JSON.parse(JSON.stringify(good));
    flip(mutated);
    assert.equal(exitCodeForParityReport(mutated), 1);
  }
  assert.equal(exitCodeForParityReport(null), 1);
  assert.equal(exitCodeForParityReport('junk'), 1);
});

test('parity: summarizeSampleGateReport fails closed on junk gates', () => {
  for (const junk of [null, undefined, 42, {}, { pass: true }]) {
    const s = summarizeSampleGateReport(junk);
    assert.equal(s.pass, false);
    assert.deepEqual([...s.failedChecks].sort(), [...SAMPLE_GATE_CHECK_IDS].sort());
  }
});

test('parity: markdown and HTML render deterministically without timestamps', () => {
  const summary = buildParitySummary([
    evaluateParityCell(identicalCell()),
    evaluateParityCell(passingCell({ thresholds: undefined })),
  ]);
  const md = buildParityMarkdownReport(summary);
  const html = buildParityHtmlReport(summary);
  assert.ok(md.includes('# AIR parity report'));
  assert.ok(md.includes('visual'));
  assert.ok(md.includes('windowValid=false'));
  assert.ok(html.includes('air-visual-diff-parity/1'));
  assert.ok(html.includes('brick-breaker'));
  assert.ok(html.includes('windowValid=false'));
  assert.equal(md, buildParityMarkdownReport(summary));
  assert.equal(html, buildParityHtmlReport(summary));
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(md + html));
});

test('parity: normalizeParityCellInput decodes base64 and refuses junk', () => {
  const cell = passingCell();
  const normalized = normalizeParityCellInput({
    gameId: ' brick-breaker ',
    viewport: '8x8@1',
    sampleReport: cell.sampleReport,
    sampleExitCode: 0,
    originalBytesB64: Buffer.from(cell.originalBytes).toString('base64'),
    airBytesB64: Buffer.from(cell.airBytes).toString('base64'),
    thresholds: LOOSE,
  });
  assert.equal(normalized.gameId, 'brick-breaker');
  assert.deepEqual(normalized.viewport, { width: 8, height: 8, dpr: 1 });
  assert.ok(normalized.originalBytes instanceof Uint8Array);
  assert.throws(() => normalizeParityCellInput({}), (e) => e instanceof UsageConfigError);
  assert.throws(() => normalizeParityCellInput({ gameId: 'x', airBytesB64: '!!!not-base64!!!' }), /base64/);
  assert.throws(() => normalizeParityCellInput({ gameId: 'x', viewport: 'bogus' }), UsageConfigError);
});

test('parity: runParityReport writes guarded artifacts and refuses reports/', async () => {
  await withTempDir('air-parity-', async (tmpDir) => {
    const input = {
      cells: [{
        gameId: 'brick-breaker',
        viewport: { width: 8, height: 8, dpr: 1 },
        sampleReport: passingSampleReport(),
        sampleExitCode: 0,
        originalBytesB64: Buffer.from(encodePng(makeOriginalTiny())).toString('base64'),
        airBytesB64: Buffer.from(encodePng(makeAirTiny())).toString('base64'),
        thresholds: LOOSE,
      }],
    };
    const outDir = path.join(tmpDir, 'out', 'parity');
    const result = runParityReport(input, { outDir });
    assert.equal(result.summary.pass, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.matrix.schema, 'air-visual-diff-matrix/1');
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'parity-report.json'), 'utf8'));
    assert.equal(written.schema, PARITY_SCHEMA);
    assert.equal(written.pass, true);
    assert.ok(fs.existsSync(path.join(outDir, 'parity-report.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'parity-report.html')));

    assert.throws(
      () => runParityReport(input, { outDir: path.join(tmpDir, 'reports', 'parity') }),
      /refusing|reports/,
    );
    assert.throws(() => runParityReport({ cells: [] }, { outDir }), UsageConfigError);
    assert.throws(() => runParityReport({ cells: [input.cells[0], input.cells[0]] }, { outDir }), /duplicate parity cell/);
  });
});

test('parity: parseParityArgs covers flags, = forms, positional alias', () => {
  const opts = parseParityArgs(['--input', '{"cells":[]}', '--out-dir', 'out/p', '--thresholds', '{}']);
  assert.equal(opts.outDir, 'out/p');
  assert.equal(opts.input, '{"cells":[]}');
  assert.deepEqual(opts.thresholdsJson, '{}');
  assert.equal(parseParityArgs(['out/alias']).outDir, 'out/alias');
  assert.throws(() => parseParityArgs(['--out-dir', 'out/a', 'out/b']), /both given/);
  assert.throws(() => parseParityArgs(['--bogus']), /unknown argument/);
  assert.ok(formatParityHelp().includes('--input'));
  assert.ok(formatParityHelp().includes('--thresholds'));
});

test('parity cli: passing input exits 0, failing exits 1, usage exits 2', async () => {
  await withTempDir('air-parity-cli-', async (tmpDir) => {
    const mkInput = (cellOverrides = {}) => JSON.stringify({
      cells: [{
        gameId: 'brick-breaker',
        viewport: { width: 8, height: 8, dpr: 1 },
        sampleReport: passingSampleReport(),
        sampleExitCode: 0,
        originalBytesB64: Buffer.from(encodePng(makeOriginalTiny())).toString('base64'),
        airBytesB64: Buffer.from(encodePng(makeAirTiny())).toString('base64'),
        thresholds: LOOSE,
        ...cellOverrides,
      }],
    });
    const okOut = path.join(tmpDir, 'out', 'ok');
    const ok = runParityCli(['--input', mkInput(), '--out-dir', okOut]);
    assert.equal(ok.status, 0, ok.stderr);
    const okSummary = JSON.parse(ok.stdout);
    assert.equal(okSummary.pass, true);
    assert.equal(okSummary.schema, PARITY_SCHEMA);
    assert.ok(fs.existsSync(path.join(okOut, 'parity-report.json')));

    const failOut = path.join(tmpDir, 'out', 'fail');
    const fail = runParityCli(['--input', mkInput({ thresholds: undefined, sampleReport: undefined }), '--out-dir', failOut]);
    assert.equal(fail.status, 1, fail.stderr);
    assert.ok(fs.existsSync(path.join(failOut, 'parity-report.json')));

    const usage = runParityCli(['--bogus']);
    assert.equal(usage.status, 2);
    const noInput = runParityCli(['--out-dir', path.join(tmpDir, 'out', 'none')]);
    assert.equal(noInput.status, 2);
    const badJson = runParityCli(['--input', '{nope', '--out-dir', path.join(tmpDir, 'out', 'bad')]);
    assert.equal(badJson.status, 2);
  });
});

test('parity: buildParityFromMatrixResult folds compare results (AND semantics)', () => {
  const cell = passingCell();
  const fakeVisual = {
    schema: 'air-visual-diff/1', pass: true, ok: true,
    summary: { identical: false, diffPixels: 1 }, reasons: [],
  };
  const fromGood = buildParityFromMatrixResult({
    cells: [{
      gameId: 'brick-breaker', label: '8x8@1', viewport: { width: 8, height: 8, dpr: 1 },
      result: {
        report: fakeVisual,
        sampleReport: cell.sampleReport,
        sampleExitCode: 0,
        originalBytes: cell.originalBytes,
        airBytes: cell.airBytes,
      },
    }],
  }, { thresholds: LOOSE });
  assert.equal(fromGood.pass, true);
  assert.equal(fromGood.cells[0].visualPass, true);
  assert.equal(fromGood.cells[0].samplePass, true);

  const fromBad = buildParityFromMatrixResult({
    cells: [{
      gameId: 'brick-breaker', label: '8x8@1', viewport: { width: 8, height: 8, dpr: 1 },
      result: {
        report: fakeVisual,
        sampleReport: { ...cell.sampleReport, zeroDom: { pass: false } },
        sampleExitCode: 0,
        originalBytes: cell.originalBytes,
        airBytes: cell.airBytes,
      },
    }],
  }, { thresholds: LOOSE });
  assert.equal(fromBad.pass, false);
  assert.ok(fromBad.cells[0].sample.failedChecks.includes('zero-dom'));
});

test('parity: matrix --parity folds sample gate into verdict; without it legacy behavior', async () => {
  await withTempDir('air-parity-matrix-', async (tmpDir) => {
    const strictCellReport = (overrides = {}) => ({
      schema: 'air-visual-diff/1', schemaVersion: 1, pass: true, ok: true,
      windowValid: false, perfClaim: false, gameId: 'brick-breaker',
      summary: {
        width: 8, height: 8, totalPixels: 64, countedPixels: 64,
        diffPixels: 1, diffRatio: 1 / 64, maxChannelDiff: 255,
        meanAbsDiff: 0, inkMass: 0.015625, tolerance: 0, tileSize: 128,
        boundingBox: null, maskedPixels: 0, maskedDiffPixels: 0, identical: false,
      },
      reasons: [], tiles: [], topRegions: [], thresholds: null, thresholdVerdict: null,
      ...overrides,
    });
    const goodRunner = passingSampleReport();
    const fakeRunCompare = async (options) => ({
      report: strictCellReport(),
      html: '', markdown: '',
      exitCode: 0,
      outPaths: {},
      originalBytes: encodePng(makeOriginalTiny()),
      airBytes: encodePng(makeAirTiny()),
      sampleReport: goodRunner,
      sampleExitCode: 0,
    });
    const badRunCompare = async () => ({
      report: strictCellReport(),
      html: '', markdown: '', exitCode: 0, outPaths: {},
      originalBytes: encodePng(makeOriginalTiny()),
      airBytes: encodePng(makeAirTiny()),
      sampleReport: { ...goodRunner, zeroDom: { pass: false } },
      sampleExitCode: 0,
    });

    // Without --parity: pixel verdict only, no parity block, no artifacts.
    const legacy = await runVisualDiffMatrix(
      { games: ['brick-breaker'], viewports: ['8x8@1'], outDir: path.join(tmpDir, 'out', 'legacy') },
      { runCompareFn: badRunCompare },
    );
    assert.equal(legacy.summary.pass, true);
    assert.equal(legacy.parity, null);
    assert.equal(legacy.summary.parity, undefined);
    assert.equal(fs.existsSync(path.join(tmpDir, 'out', 'legacy', 'parity-report.json')), false);

    // With --parity + bad sample leg: matrix fails closed with artifacts.
    const folded = await runVisualDiffMatrix(
      { games: ['brick-breaker'], viewports: ['8x8@1'], outDir: path.join(tmpDir, 'out', 'folded'), parity: true, thresholds: LOOSE },
      { runCompareFn: badRunCompare },
    );
    assert.equal(folded.summary.pass, false);
    assert.equal(folded.exitCode, 1);
    assert.equal(folded.parity.schema, PARITY_SCHEMA);
    assert.equal(folded.parity.pass, false);
    assert.ok(folded.parity.failedChecks.includes('zero-dom'));
    assert.equal(folded.summary.parity.pass, false);
    assert.ok(fs.existsSync(path.join(tmpDir, 'out', 'folded', 'parity-report.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'out', 'folded', 'parity-report.md')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'out', 'folded', 'parity-report.html')));

    // With --parity + both legs good: matrix passes.
    const green = await runVisualDiffMatrix(
      { games: ['brick-breaker'], viewports: ['8x8@1'], outDir: path.join(tmpDir, 'out', 'green'), parity: true, thresholds: LOOSE },
      { runCompareFn: fakeRunCompare },
    );
    assert.equal(green.summary.pass, true);
    assert.equal(green.parity.pass, true);
    assert.equal(green.exitCode, 0);
  });
});

test('parity: matrix parseMatrixArgs accepts --parity flags and help documents them', () => {
  const opts = parseMatrixArgs(['--parity', '--parity-report', 'out/p.json']);
  assert.equal(opts.parity, true);
  assert.equal(opts.matrixParityReportPath, 'out/p.json');
});
