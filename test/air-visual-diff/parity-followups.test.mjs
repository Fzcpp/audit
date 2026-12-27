// M681 parity followup tests: F1-F12 regression and mutation teeth.
// Pure Node 20 built-ins only; no Chrome, no network, no external paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
} from '../../tools/air-visual-diff/parity.mjs';
import { runVisualDiffMatrix, parseMatrixArgs, formatMatrixHelp, sortMatrixCells } from '../../tools/air-visual-diff/matrix.mjs';
import { parseCompareArgs, formatCompareHelp, UsageConfigError } from '../../tools/air-visual-diff/compare.mjs';
import {
  evaluateSampleGate,
  exitCodeForSampleGateReport,
  SAMPLE_GATE_CHECK_IDS,
} from '../../tools/air-gate/sample-gate.mjs';
import { computeVisualDiff, normalizeImageInput } from '../../tools/air-visual-diff/diff.mjs';
import { buildVisualDiffReport, stableStringify } from '../../tools/air-visual-diff/report.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { makeOriginalTiny, makeAirTiny, makeImage } from './fixtures.mjs';

const PARITY_SCRIPT = fileURLToPath(new URL('../../tools/air-visual-diff/parity.mjs', import.meta.url));

const LOOSE = { maxDiffPixels: 10, maxDiffRatio: 0.5, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 99, tolerance: 0 };
const STRICT = { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0 };

function makeRunnerReport(airBytes, overrides = {}) {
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
    screenshot: {
      present: true,
      byteLength: airBytes.byteLength,
      sha256: createHash('sha256').update(airBytes).digest('hex'),
    },
    failedChecks: [],
    reasons: [],
    ...overrides,
  };
}

function tinyPair() {
  return { original: encodePng(makeOriginalTiny()), air: encodePng(makeAirTiny()) };
}

function evidenceCell(overrides = {}) {
  const { original, air } = tinyPair();
  return {
    gameId: 'brick-breaker',
    viewport: { width: 8, height: 8, dpr: 1 },
    sampleReport: makeRunnerReport(air),
    sampleExitCode: 0,
    originalBytes: original,
    airBytes: air,
    ...overrides,
  };
}

function toB64(u8) {
  return Buffer.from(u8).toString('base64');
}

function inputJsonCell(overrides = {}) {
  const cell = evidenceCell(overrides);
  const out = {
    gameId: cell.gameId,
    viewport: cell.viewport,
    label: cell.label,
    sampleReport: cell.sampleReport,
    sampleExitCode: cell.sampleExitCode,
    originalBytesB64: toB64(cell.originalBytes),
    airBytesB64: toB64(cell.airBytes),
    thresholds: cell.thresholds,
  };
  if (out.label === undefined) delete out.label;
  if (out.thresholds === undefined) delete out.thresholds;
  if (cell.pixelThresholds !== undefined) out.pixelThresholds = cell.pixelThresholds;
  if (cell.tolerance !== undefined) out.tolerance = cell.tolerance;
  return out;
}

function runParityCli(args) {
  const res = spawnSync(process.execPath, [PARITY_SCRIPT, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
}

test('M681 F1: supplied visualReport cannot bypass parity ladder, schema, or non-empty reasons', () => {
  const { original, air } = tinyPair();
  const diff = computeVisualDiff(normalizeImageInput(original), normalizeImageInput(air), { tolerance: 0 });
  const ungatedVisual = buildVisualDiffReport({ originalBytes: original, airBytes: air, diff, meta: { gameId: 'brick-breaker' } });
  assert.equal(ungatedVisual.pass, true, 'precondition: compare report without thresholds passes');
  assert.equal(ungatedVisual.thresholds, null);

  const c1 = evidenceCell({ visualReport: ungatedVisual, thresholds: STRICT });
  const r1 = evaluateParityCell(c1);
  assert.equal(r1.visualPass, false, 'ungated visual report must not pass strict parity ladder');
  assert.equal(r1.pass, false);
  assert.ok(r1.reasons.some((r) => r.includes('visual ladder')), `reasons=${JSON.stringify(r1.reasons)}`);

  const bogusSchema = { ...ungatedVisual, schema: 'bogus/9', summary: { ...ungatedVisual.summary, diffPixels: 0, diffRatio: 0, inkMass: 0, maxChannelDiff: 0, meanAbsDiff: 0, tolerance: 0 } };
  const r2 = evaluateParityCell(evidenceCell({ visualReport: bogusSchema, thresholds: LOOSE }));
  assert.equal(r2.visualPass, false);
  assert.equal(r2.pass, false);

  const withReasons = { ...evidenceCell().visualReport, schema: 'air-visual-diff/1', pass: true, ok: true, reasons: ['hidden error'] };
  const r3 = evaluateParityCell(evidenceCell({ visualReport: withReasons, thresholds: LOOSE }));
  assert.equal(r3.visualPass, false);
  assert.equal(r3.pass, false);

  // Positive control: a properly passing report with matching stats passes.
  const okVisual = buildVisualDiffReport({ originalBytes: original, airBytes: original, diff: computeVisualDiff(normalizeImageInput(original), normalizeImageInput(original), { tolerance: 0 }), thresholds: STRICT, meta: { gameId: 'brick-breaker' } });
  const identicalPng = original;
  const okRow = evaluateParityCell({
    gameId: 'brick-breaker', viewport: '8x8@1',
    originalBytes: identicalPng, airBytes: identicalPng,
    sampleReport: makeRunnerReport(identicalPng), sampleExitCode: 0,
    visualReport: okVisual, thresholds: STRICT,
  });
  assert.equal(okRow.pass, true, `expected pass, reasons=${JSON.stringify(okRow.reasons)}`);
  assert.equal(okRow.label, '8x8@1');
});

test('M681 F1: matrix --parity applies parity ladder to supplied compare reports', async () => {
  await withTempDir('m681-matrix-ladder-', async (tmpDir) => {
    const { original, air } = tinyPair();
    const diff = computeVisualDiff(normalizeImageInput(original), normalizeImageInput(air), { tolerance: 0 });
    const ungated = buildVisualDiffReport({ originalBytes: original, airBytes: air, diff, meta: { gameId: 'brick-breaker' } });
    const fakeCompare = async () => ({
      report: ungated, html: '', markdown: '', exitCode: 0, outPaths: {},
      originalBytes: original, airBytes: air,
      sampleReport: makeRunnerReport(air), sampleExitCode: 0,
    });
    const looseMatrix = await runVisualDiffMatrix(
      { games: ['brick-breaker'], viewports: ['8x8@1'], outDir: path.join(tmpDir, 'out', 'loose'), parity: true, thresholds: LOOSE },
      { runCompareFn: fakeCompare },
    );
    assert.equal(looseMatrix.summary.pass, true, JSON.stringify(looseMatrix.parity.reasons));
    assert.equal(looseMatrix.exitCode, 0);

    const strictMatrix = await runVisualDiffMatrix(
      { games: ['brick-breaker'], viewports: ['8x8@1'], outDir: path.join(tmpDir, 'out', 'strict'), parity: true },
      { runCompareFn: fakeCompare },
    );
    assert.equal(strictMatrix.summary.pass, false);
    assert.equal(strictMatrix.exitCode, 1);
  });
});

test('M681 F2: runParityReport embedded matrix matches canonical labels without O(n^2) lookups', () => {
  const cell = inputJsonCell({ thresholds: LOOSE });
  delete cell.label;
  delete cell.viewport;
  cell.viewport = '8x8@1';
  const res = runParityReport({ cells: [cell] }, {});
  assert.equal(res.summary.pass, true, JSON.stringify(res.summary.reasons));
  assert.equal(res.matrix.pass, true, `matrix.pass=${res.matrix.pass}, cell=${JSON.stringify(res.matrix.cells[0])}`);
  assert.equal(res.matrix.cells[0].status, 'pass');
  assert.equal(res.matrix.cells[0].label, '8x8@1');
  assert.equal(res.matrix.cells[0].diffPixels, 1);
  assert.equal(res.exitCode, 0);

  // Sample-only failure fails summary, while visual-only matrix reflects visual leg.
  const badRunner = inputJsonCell({
    thresholds: LOOSE,
    sampleReport: makeRunnerReport(tinyPair().air, { zeroDom: { pass: false, probe: null, reasons: [] } }),
  });
  delete badRunner.label;
  const res2 = runParityReport({ cells: [badRunner] }, {});
  assert.equal(res2.summary.pass, false);
  assert.equal(res2.exitCode, 1);
  assert.equal(res2.matrix.pass, true, 'visual-only matrix rebuild documented as pixel leg only');
});

test('M681 F4: multi-viewport cells without explicit labels, duplicate aliases, gameId validation', () => {
  const mk = (viewport, extra = {}) => {
    const c = inputJsonCell({ thresholds: LOOSE, ...extra });
    c.viewport = viewport;
    delete c.label;
    return c;
  };
  const twoViewports = runParityReport({ cells: [mk('1000x900@1'), mk('800x600@1')] }, {});
  assert.equal(twoViewports.summary.cellCount, 2);
  assert.deepEqual(twoViewports.summary.cells.map((c) => c.label).sort(), ['1000x900@1', '800x600@1']);

  assert.throws(() => runParityReport({
    cells: [mk('8x8@1'), { ...mk('8x8@1'), label: '8x8@1' }],
  }, {}), /duplicate parity cell/);

  assert.throws(() => runParityReport({ cells: [mk('8x8@1', { gameId: '../evil' })] }, {}), (e) => e instanceof UsageConfigError);
  const strVp = evaluateParityCell(evidenceCell({ viewport: '8x8@1', thresholds: LOOSE }));
  assert.equal(strVp.label, '8x8@1');
  assert.deepEqual(strVp.viewport, { width: 8, height: 8, dpr: 1 });
});

test('M681 F5: runParityReport refuses input overwrite and hardlink aliases of input', async () => {
  await withTempDir('m681-parity-guard-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'p');
    const inputFile = path.join(tmpDir, 'out', 'input.json');
    fs.mkdirSync(path.dirname(inputFile), { recursive: true });
    const payload = { cells: [inputJsonCell({ thresholds: LOOSE })] };
    fs.writeFileSync(inputFile, JSON.stringify(payload), 'utf8');

    // Output report aliases input file directly.
    assert.throws(() => runParityReport(payload, {
      inputFilePath: inputFile,
      reportPath: inputFile,
      outDir,
    }), /refusing to overwrite input-protected path/);
    assert.deepEqual(JSON.parse(fs.readFileSync(inputFile, 'utf8')), payload);

    // Hardlink alias of input file (when filesystem supports hardlinks).
    const hardlinkTarget = path.join(tmpDir, 'out', 'p', 'parity-report.json');
    fs.mkdirSync(path.dirname(hardlinkTarget), { recursive: true });
    try {
      fs.linkSync(inputFile, hardlinkTarget);
      assert.throws(() => runParityReport(payload, {
        inputFilePath: inputFile,
        reportPath: hardlinkTarget,
      }), /refusing to overwrite input-protected path/);
    } finally {
      try { fs.unlinkSync(hardlinkTarget); } catch { /* ignore */ }
    }

    // Hardlink collision between two distinct parity output targets.
    const outA = path.join(tmpDir, 'out', 'a.json');
    const outB = path.join(tmpDir, 'out', 'b.md');
    fs.writeFileSync(outA, 'x', 'utf8');
    try {
      fs.linkSync(outA, outB);
      assert.throws(() => runParityReport(payload, {
        reportPath: outA, markdownPath: outB, htmlPath: path.join(tmpDir, 'out', 'c.html'),
      }), /refusing to write colliding parity output paths/);
    } finally {
      try { fs.unlinkSync(outB); } catch { /* ignore */ }
      try { fs.unlinkSync(outA); } catch { /* ignore */ }
    }
  });
});

test('M681 F7: CLI @file input, malformed --thresholds exit 2, missing input file exit 2, flag conflicts', async () => {
  await withTempDir('m681-parity-cli-', async (tmpDir) => {
    const inputFile = path.join(tmpDir, 'cells.json');
    fs.writeFileSync(inputFile, JSON.stringify({ cells: [inputJsonCell({ thresholds: LOOSE })] }), 'utf8');

    const viaAtFile = runParityCli(['--input', '@' + inputFile, '--out-dir', path.join(tmpDir, 'out', 'atfile')]);
    assert.equal(viaAtFile.status, 0, `stderr=${viaAtFile.stderr}`);
    const summaryOut = JSON.parse(viaAtFile.stdout);
    assert.equal(summaryOut.pass, true);

    const viaFile = runParityCli(['--input-file', inputFile, '--out-dir', path.join(tmpDir, 'out', 'viafile')]);
    assert.equal(viaFile.status, 0, viaFile.stderr);

    // Same input file passed via --input-file while --report targets the input itself -> exit 2, input intact.
    const inputBefore = fs.readFileSync(inputFile, 'utf8');
    const overwriteSelf = runParityCli(['--input-file', inputFile, '--report', inputFile]);
    assert.equal(overwriteSelf.status, 2, `expected 2, got ${overwriteSelf.status}: ${overwriteSelf.stderr}`);
    assert.equal(fs.readFileSync(inputFile, 'utf8'), inputBefore);

    const badThresh = runParityCli(['--input-file', inputFile, '--thresholds', '{bad', '--out-dir', path.join(tmpDir, 'out', 'bt')]);
    assert.equal(badThresh.status, 2, `stderr=${badThresh.stderr}`);
    assert.equal(fs.existsSync(path.join(tmpDir, 'out', 'bt', 'parity-report.json')), false);
    assert.ok(!badThresh.stderr.includes('SyntaxError:'), 'no raw stack trace for usage error');

    const arrayThresh = runParityCli(['--input-file', inputFile, '--thresholds', '[1]', '--out-dir', path.join(tmpDir, 'out', 'at')]);
    assert.equal(arrayThresh.status, 2);

    const missingFile = runParityCli(['--input-file', path.join(tmpDir, 'missing.json'), '--out-dir', path.join(tmpDir, 'out', 'mf')]);
    assert.equal(missingFile.status, 2, `expected 2, got ${missingFile.status}`);

    const bothInputs = runParityCli(['--input-file', inputFile, '--input', '{}', '--out-dir', path.join(tmpDir, 'out', 'both')]);
    assert.equal(bothInputs.status, 2);

    const twoPos = runParityCli([path.join(tmpDir, 'out', 'a'), path.join(tmpDir, 'out', 'b')]);
    assert.equal(twoPos.status, 2);
  });
});

test('M681 F7: help documents flags, defaults, masks and matrix parity caveats; --parity-* need --parity', () => {
  const help = formatParityHelp();
  for (const needle of ['@file', '--input-file', '--thresholds', '--game-dir', '--games-root', 'strict-zero', 'mutually exclusive', 'maskRegions', 'visual-only']) {
    assert.ok(help.includes(needle), `parity help missing ${needle}`);
  }
  assert.throws(() => parseParityArgs(['--input', '{}', '--input-file', 'x.json']), /mutually exclusive/);
  assert.throws(() => parseParityArgs(['out/a', 'out/b']), /at most one positional/);
});

test('M681 F7: matrix and compare CLI flag/help consistency', async () => {
  assert.throws(() => parseCompareArgs(['out/a', '--out-dir', 'out/b']), /both given; pass only one/);
  assert.throws(() => parseCompareArgs(['out/a', 'out/b']), /at most one positional/);
  assert.equal(parseCompareArgs(['out/pos']).outDir, 'out/pos');
  assert.ok(formatCompareHelp().includes('Positional alias'));

  await withTempDir('m681-matrix-help-', async (tmpDir) => {
    await assert.rejects(
      runVisualDiffMatrix({ games: ['brick-breaker'], viewports: ['8x8@1'], outDir: path.join(tmpDir, 'out', 'm'), matrixParityReportPath: path.join(tmpDir, 'out', 'p.json') }, {}),
      /require --parity/,
    );
  });

  const mHelp = formatMatrixHelp();
  assert.ok(mHelp.includes('requires --parity'));
  assert.ok(mHelp.includes('--no-air') && mHelp.includes('unmasked'));
});

test('M681 F9: tie-breaking order-independent, missing reasons never throws, HTML sorts cells', () => {
  const mkRow = (tag) => ({
    gameId: 'g', label: null, viewport: null, pass: false, visualPass: false, samplePass: true,
    sample: { pass: true, failedChecks: [], checks: {} },
    visual: { diffPixels: 1 }, reasons: [tag],
  });
  const s1 = buildParitySummary([mkRow('alpha'), mkRow('beta')]);
  const s2 = buildParitySummary([mkRow('beta'), mkRow('alpha')]);
  assert.equal(stableStringify(s1), stableStringify(s2));
  assert.equal(s1.reasons.length, 3);

  // Pre-evaluated row with no reasons and failed pass never throws and fails closed with reason.
  const noReasons = buildParitySummary([{ pass: false, visualPass: false, sample: {} }]);
  assert.equal(noReasons.pass, false);
  assert.ok(Array.isArray(noReasons.cells[0].reasons) && noReasons.cells[0].reasons.length > 0);

  // Forged pre-evaluated pass=true cannot lift samplePass=false.
  const forged = buildParitySummary([{
    gameId: 'g', label: 'l', pass: true, ok: true, visualPass: true, samplePass: false,
    sample: { pass: false, failedChecks: ['visual'] }, visual: {}, reasons: [],
  }]);
  assert.equal(forged.pass, false);
  assert.equal(forged.cells[0].pass, false);
  assert.equal(exitCodeForParityReport(forged), 1);

  // HTML deterministic regardless of s.cells array permutation for distinct keys.
  const rows = [
    evaluateParityCell(evidenceCell({ gameId: 'zeta', sampleReport: makeRunnerReport(tinyPair().air, { gameId: 'zeta' }), thresholds: LOOSE })),
    evaluateParityCell(evidenceCell({ gameId: 'alpha', sampleReport: makeRunnerReport(tinyPair().air, { gameId: 'alpha' }), thresholds: LOOSE })),
  ];
  const h1 = buildParityHtmlReport({ ...s1, schema: PARITY_SCHEMA, cells: rows });
  const h2 = buildParityHtmlReport({ ...s1, schema: PARITY_SCHEMA, cells: [...rows].reverse() });
  assert.equal(h1, h2);

  // sortMatrixCells distinct-key order unchanged.
  const sorted = sortMatrixCells([
    { gameId: 'b', viewport: { width: 100, height: 100, dpr: 1 }, label: '100x100@1' },
    { gameId: 'a', viewport: { width: 200, height: 100, dpr: 1 }, label: '200x100@1' },
    { gameId: 'a', viewport: { width: 100, height: 100, dpr: 1 }, label: '100x100@1' },
  ]);
  assert.deepEqual(sorted.map((r) => `${r.gameId}|${r.label}`), ['a|100x100@1', 'a|200x100@1', 'b|100x100@1']);
});

test('M681 F10: exitCodeForParityReport and sample-gate exit-code mutation teeth', () => {
  const good = buildParitySummary([evaluateParityCell(evidenceCell({ thresholds: LOOSE }))]);
  assert.equal(good.pass, true);
  assert.equal(exitCodeForParityReport(good), 0);

  const flips = [
    (s) => { s.cellCount = 99; },
    (s) => { s.cellCount = 0; },
    (s) => { s.failedChecks = ['visual']; },
    (s) => { s.cells[0].sample.failedChecks = undefined; },
    (s) => { s.cells[0].sample.pass = false; },
    (s) => { s.windowValid = true; },
    (s) => { s.perfClaim = true; },
    (s) => { delete s.cells[0].sample; },
    (s) => { s.cells[0].visualPass = false; },
    (s) => { s.passedCells = 0; },
  ];
  for (const flip of flips) {
    const mutated = JSON.parse(JSON.stringify(good));
    flip(mutated);
    assert.equal(exitCodeForParityReport(mutated), 1, `mutation did not trip exitCodeForParityReport`);
  }

  // Sample gate cross-check: pass:true check with non-empty reasons must exit 1.
  const gate = evaluateSampleGate({
    gameId: 'brick-breaker',
    sampleReport: makeRunnerReport(tinyPair().air),
    sampleExitCode: 0,
    originalBytes: tinyPair().original,
    airBytes: tinyPair().air,
    thresholds: LOOSE,
  });
  assert.equal(exitCodeForSampleGateReport(gate), 0);
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    const bad = structuredClone(gate);
    bad.checks[id].reasons.push('forged non-empty reason');
    assert.equal(exitCodeForSampleGateReport(bad), 1, `check ${id} with non-empty reasons must exit 1`);
  }

  // summarizeSampleGateReport derives failedChecks from checks, not forged upstream list.
  const forgedSummary = summarizeSampleGateReport({ ...gate, failedChecks: [] , checks: { ...gate.checks, visual: { id: 'visual', pass: false, reasons: ['bad'], status: 'evaluated' } } });
  assert.equal(forgedSummary.pass, false);
  assert.deepEqual(forgedSummary.failedChecks, ['visual']);
});

test('M681 F11: resolved thresholds, unified tolerance between legs, richer ladder rendering', () => {
  // Partial thresholds object must be echoed resolved (all 6 keys), not partial.
  const r = runParityReport({
    cells: [inputJsonCell({ thresholds: { maxDiffPixels: 10, maxDiffRatio: 0.5, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 9 } })],
  }, {});
  assert.equal(Object.keys(r.summary.thresholds).sort().length, 6);
  assert.deepEqual(r.summary.thresholds, r.summary.cells[0].thresholds);
  assert.equal(r.summary.thresholds.tolerance, 0);

  // Tolerance override: pixel (5,5) delta 2 with tolerance 4 -> diffPixels 0 in BOTH legs.
  const origImg = makeOriginalTiny();
  const airImg = makeImage(8, 8, (x, y) => {
    if (x === 5 && y === 5) return [2, 0, 0, 255];
    return (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255];
  });
  const ob = encodePng(origImg);
  const ab = encodePng(airImg);
  const row = evaluateParityCell({
    gameId: 'brick-breaker', viewport: '8x8@1', originalBytes: ob, airBytes: ab,
    sampleReport: makeRunnerReport(ab), sampleExitCode: 0,
    thresholds: { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0 },
    tolerance: 4,
  });
  assert.equal(row.thresholds.tolerance, 4);
  assert.equal(row.visual.diffPixels, 0, `visual leg used tolerance: ${row.visual.diffPixels}`);
  assert.equal(row.sample.failedChecks.includes('visual') && row.reasons.some((s) => s.includes('disagrees with effective threshold tolerance')), false, `legs disagreed on tolerance: ${row.reasons}`);

  // Mask regions fail closed with an explicit reason rather than silent leg divergence.
  const masked = evaluateParityCell(evidenceCell({ thresholds: LOOSE, maskRegions: ['5,5,1,1'] }));
  assert.equal(masked.pass, false);
  assert.ok(masked.reasons.some((s) => s.includes('maskRegions not supported by parity')));

  // Thresholds and ladder columns appear in Markdown and HTML; JSON row carries full stats.
  const md = r.markdown;
  const html = r.html;
  assert.ok(md.includes('maxDiffPixels=') && md.includes('tolerance='));
  assert.ok(md.includes('diffRatio') && md.includes('inkMass') && md.includes('hotspotTiles'));
  assert.ok(html.includes('thresholds (resolved ladder)') && html.includes('hotspotTiles'));
  assert.equal(typeof r.summary.cells[0].visual.diffRatio, 'number');
  assert.equal(typeof r.summary.cells[0].visual.inkMass, 'number');
  assert.equal(typeof r.summary.cells[0].visual.hotspotTiles, 'number');
  assert.equal(typeof r.summary.cells[0].visual.tolerance, 'number');
});

test('M681 F11: sample.checks carries status without breaking pass/reasonCount shape', () => {
  const row = evaluateParityCell(evidenceCell({ thresholds: LOOSE }));
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    assert.equal(row.sample.checks[id].pass, true);
    assert.equal(row.sample.checks[id].reasonCount, 0);
    assert.equal(row.sample.checks[id].status, 'evaluated');
  }
});

test('M681 anti-quadratic: buildParitySummary over 4000 failing rows stays linear', () => {
  const N = 4000;
  const rows = Array.from({ length: N }, (_, i) => ({
    gameId: `game-${String(i).padStart(5, '0')}`,
    label: '8x8@1',
    viewport: { width: 8, height: 8, dpr: 1 },
    pass: false,
    visualPass: false,
    samplePass: true,
    sample: { pass: true, failedChecks: [], checks: {} },
    visual: { diffPixels: 0 },
    reasons: [`failure-${i}`],
  }));
  const start = process.cpuUsage();
  const s = buildParitySummary(rows);
  const cpu = process.cpuUsage(start);
  const ms = (cpu.user + cpu.system) / 1000;
  assert.equal(s.cellCount, N);
  assert.equal(s.reasons.length, N + 1);
  assert.ok(ms < 2000, `4000-row summary took ${ms.toFixed(1)}ms CPU`);
});

test('M681 F6: normalizeParityCellInput accepts typed arrays for API callers and validates gameId', () => {
  const { original, air } = tinyPair();
  const norm = normalizeParityCellInput({ gameId: 'brick-breaker', viewport: '8x8@1', originalBytes: original, airBytes: air });
  assert.equal(norm.originalBytes, original);
  assert.equal(norm.label, '8x8@1');
  assert.throws(() => normalizeParityCellInput({ gameId: 'bad id!' }), UsageConfigError);
});

test('M681 F11: per-cell pixelThresholds / thresholds override run --thresholds; thresholdsUniform flag accurate', () => {
  const cellLoose = inputJsonCell({ pixelThresholds: LOOSE });
  delete cellLoose.thresholds;
  const strictRun = runParityReport({ cells: [cellLoose] }, { thresholds: STRICT });
  assert.equal(strictRun.summary.pass, true, `cell pixelThresholds LOOSE should win over run STRICT: ${strictRun.summary.reasons}`);
  assert.equal(strictRun.summary.cells[0].thresholds.maxDiffPixels, LOOSE.maxDiffPixels);
  assert.equal(strictRun.summary.thresholdsUniform, true);

  const cellStrict = inputJsonCell({ thresholds: STRICT, viewport: '8x8@2' });
  const mixed = runParityReport({ cells: [cellLoose, cellStrict] }, {});
  assert.equal(mixed.summary.thresholdsUniform, false);
  assert.equal(mixed.summary.pass, false);
  assert.equal(mixed.summary.cells.length, 2);

  // options.thresholds non-object is a usage refusal (exit 2 class).
  assert.throws(() => runParityReport({ cells: [inputJsonCell()] }, { thresholds: [1] }), UsageConfigError);
});
