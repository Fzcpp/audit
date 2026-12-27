// M695 parity tools followups: G1-G7, G9, G10 (+ G11 pins). Pure Node only.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PARITY_SCHEMA,
  PARITY_SCHEMA_VERSION,
  evaluateParityCell,
  buildParitySummary,
  exitCodeForParityReport,
} from '../../tools/air-visual-diff/parity.mjs';
import {
  parseMatrixArgs,
  formatMatrixHelp,
  buildMatrixSummary,
  buildMatrixHtmlReport,
  buildMatrixMarkdownReport,
} from '../../tools/air-visual-diff/matrix.mjs';
import { parseCompareArgs, formatCompareHelp } from '../../tools/air-visual-diff/compare.mjs';
import {
  buildVisualDiffHtmlReport,
  buildVisualDiffMarkdownReport,
  stableStringify,
} from '../../tools/air-visual-diff/report.mjs';

function matrixCell(label, diffPixels) {
  return {
    gameId: 'brick-breaker', label, viewport: { width: 8, height: 8, dpr: 1 },
    status: 'fail',
    report: {
      pass: false, ok: false, reasons: ['x'],
      summary: { identical: false, diffPixels, diffRatio: 0.1, inkMass: 0, maxChannelDiff: 1, hotspotTiles: 2 },
    },
  };
}

function greenParity() {
  return {
    schema: PARITY_SCHEMA, schemaVersion: PARITY_SCHEMA_VERSION, pass: true, ok: true,
    windowValid: false, perfClaim: false,
    cellCount: 1, passedCells: 1, failedCells: 0, failedChecks: [],
    thresholds: { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0 },
    thresholdsUniform: true, reasons: [],
    cells: [{
      pass: true, ok: true, visualPass: true, samplePass: true, reasons: [],
      sample: { pass: true, failedChecks: [], checks: { visual: { pass: true, reasonCount: 0, status: 'evaluated' } } },
      visual: { diffPixels: 0, thresholdPass: true },
    }],
  };
}

test('M695 G1: matrix refuses more than one positional', () => {
  assert.throws(() => parseMatrixArgs(['out/a', 'out/b']), /at most one positional/);
  assert.equal(parseMatrixArgs(['out/a']).outDir, 'out/a');
});

test('M695 G2: alias conflicts refused (matrix --game/--games, --viewports/--viewport; compare --report/--out)', () => {
  assert.throws(() => parseMatrixArgs(['--game', 'brick-breaker', '--games', 'fruit-ninja']), /mutually exclusive/);
  assert.throws(() => parseMatrixArgs(['--games', 'fruit-ninja', '--game', 'brick-breaker']), /mutually exclusive/);
  assert.throws(() => parseMatrixArgs(['--viewports', '800x600@1', '--viewport', '1000x900@1']), /mutually exclusive/);
  assert.throws(() => parseMatrixArgs(['--viewport', '1000x900@1', '--viewports', '800x600@1']), /mutually exclusive/);
  assert.throws(() => parseCompareArgs(['--report', 'out/a/x.json', '--out', 'out/a/y.json']), /mutually exclusive/);
  assert.throws(() => parseCompareArgs(['--out', 'out/a/y.json', '--report', 'out/a/x.json']), /mutually exclusive/);
  // Single alias still works.
  assert.equal(parseMatrixArgs(['--game', 'brick-breaker']).gameId, 'brick-breaker');
  assert.equal(parseMatrixArgs(['--viewport', '800x600@1']).viewports, '800x600@1');
  assert.equal(parseCompareArgs(['--out', 'out/a/y.json']).reportPath, 'out/a/y.json');
  assert.match(formatMatrixHelp(), /mutually exclusive with --game/);
  assert.match(formatMatrixHelp(), /mutually exclusive with --viewport/);
  assert.match(formatCompareHelp(), /mutually exclusive/);
});

test('M695 G3: CLI numeric garbage refused at parse time (finite; thresholds >= 0; tolerance in [0,255])', () => {
  assert.throws(() => parseMatrixArgs(['--max-diff-pixels', 'abc']), /threshold maxDiffPixels must be a finite number >= 0/);
  assert.throws(() => parseMatrixArgs(['--tolerance', 'abc']), /threshold tolerance must be a finite number in \[0, 255\]/);
  assert.throws(() => parseMatrixArgs(['--tolerance', '300']), /threshold tolerance/);
  assert.throws(() => parseMatrixArgs(['--max-diff-ratio', '-1']), /threshold maxDiffRatio/);
  assert.throws(() => parseCompareArgs(['--max-ink-mass', 'xyz']), /threshold maxInkMass/);
  assert.throws(() => parseCompareArgs(['--tolerance', '-5']), /threshold tolerance/);
  assert.throws(() => parseCompareArgs(['--width', 'abc']), /width must be a positive integer/);
  // Valid values still parse.
  assert.deepEqual(parseMatrixArgs(['--max-diff-pixels', '3', '--tolerance', '4']).thresholds, { maxDiffPixels: 3 });
  assert.equal(parseCompareArgs(['--tolerance', '255']).tolerance, 255);
});

test('M695 G4: buildMatrixSummary never throws without viewport and is input-order independent on key ties', () => {
  const noVp = [
    { gameId: 'brick-breaker', label: 'x', status: 'fail' },
    { gameId: 'brick-breaker', label: 'y', status: 'fail' },
  ];
  const s1 = buildMatrixSummary(noVp);
  assert.equal(s1.cellCount, 2);
  assert.equal(stableStringify(s1), stableStringify(buildMatrixSummary([...noVp].reverse())));

  const tied = [matrixCell('8x8@1', 1), matrixCell('8x8@1', 9)];
  const a = buildMatrixSummary(tied);
  const b = buildMatrixSummary([...tied].reverse());
  assert.equal(stableStringify(a), stableStringify(b));
  assert.deepEqual(a.cells.map((c) => c.diffPixels), [1, 9]);
});

test('M695 G5+G11: matrix HTML sorts cells, carries hotspot columns; null stats render n/a, never undefined/NaN', () => {
  const cells = [
    matrixCell('8x8@1', 9),
    { gameId: 'brick-breaker', label: '800x600@1', viewport: { width: 800, height: 600, dpr: 1 }, status: 'fail', report: { pass: false, reasons: ['y'], summary: { identical: false, diffPixels: null, diffRatio: null, inkMass: null } } },
    matrixCell('1000x900@1', 1),
  ];
  // Fix viewports for the two matrixCell rows to distinct sizes so sort is observable.
  cells[0].viewport = { width: 1000, height: 900, dpr: 1 };
  cells[2].viewport = { width: 800, height: 600, dpr: 1 };
  cells[2].label = '800x600@1';
  const summary = buildMatrixSummary(cells);
  const html = buildMatrixHtmlReport(summary);
  assert.ok(html.includes('hotspotTiles'));
  assert.ok(html.includes('totalHotspotTiles'));
  assert.ok(!html.includes('undefined'));
  assert.ok(!html.includes('NaN'));
  assert.ok(html.includes('n/a'));
  assert.equal(html, buildMatrixHtmlReport(buildMatrixSummary([...cells].reverse())));
  const md = buildMatrixMarkdownReport(summary);
  assert.ok(md.includes('hotspotTiles'));
});

test('M695 G6: exitCodeForParityReport cross-checks thresholds, uniform flag, reasons, sample checks, ladder verdict', () => {
  assert.equal(exitCodeForParityReport(greenParity()), 0);
  const mutations = [
    (s) => { delete s.thresholds; },
    (s) => { s.thresholdsUniform = false; },
    (s) => { s.reasons = ['boom']; },
    (s) => { s.cells[0].reasons = ['boom']; },
    (s) => { s.cells[0].sample.checks.visual.pass = false; },
    (s) => { s.cells[0].sample.checks.visual.reasonCount = 2; },
    (s) => { s.cells[0].visual.thresholdPass = false; },
    (s) => { s.failedChecks = undefined; },
  ];
  for (const mutate of mutations) {
    const forged = greenParity();
    mutate(forged);
    assert.equal(exitCodeForParityReport(forged), 1);
  }
});

test('M695 G7: parity tileSize/topRegions non-positive values fail closed with explicit reasons', () => {
  for (const [key, value, needle] of [
    ['tileSize', 0, /tileSize must be a positive integer/],
    ['tileSize', -1, /tileSize must be a positive integer/],
    ['topRegions', -1, /topRegions must be a non-negative integer/],
  ]) {
    const row = evaluateParityCell({ gameId: 'brick-breaker', viewport: '8x8@1', [key]: value });
    assert.ok(row.reasons.some((r) => needle.test(r)), `${key}=${value} reasons=${JSON.stringify(row.reasons)}`);
    assert.equal(row.pass, false);
  }
  // Valid values produce no such reason.
  const ok = evaluateParityCell({ gameId: 'brick-breaker', viewport: '8x8@1', tileSize: 4, topRegions: 0 });
  assert.ok(!ok.reasons.some((r) => /tileSize|topRegions/.test(r)));
});

test('M695 G9: visual HTML renders threshold verdict; non-finite stats render n/a', () => {
  const html = buildVisualDiffHtmlReport({ thresholds: { maxDiffPixels: 5 } });
  assert.ok(html.includes('threshold verdict:'));
  const md = buildVisualDiffMarkdownReport({
    diff: {
      width: 1, height: 1, totalPixels: 1, countedPixels: 1, diffPixels: 0,
      diffRatio: NaN, maxChannelDiff: 0, meanAbsDiff: 0, inkMass: 0,
      tolerance: 0, tiles: [], topRegions: [],
    },
  });
  assert.ok(md.includes('| diffRatio | n/a |'));
  assert.ok(!md.includes('NaN'));
  const htmlJunk = buildVisualDiffHtmlReport({
    diff: {
      width: 1, height: 1, totalPixels: 1, countedPixels: 1, diffPixels: 0,
      diffRatio: NaN, maxChannelDiff: 0, meanAbsDiff: 0, inkMass: 0,
      tolerance: 0, tiles: [], topRegions: [],
    },
  });
  assert.ok(!htmlJunk.includes('NaN'));
});

test('M695 G10: pre-evaluated parity rows resolve partial thresholds to the full ladder', () => {
  const partial = {
    gameId: 'g', label: '8x8@1', viewport: { width: 8, height: 8, dpr: 1 },
    pass: true, visualPass: true, samplePass: true,
    sample: { pass: true, failedChecks: [], checks: {} },
    visual: { diffPixels: 0 }, thresholds: { maxDiffPixels: 5 }, reasons: [],
  };
  const full = { ...partial, thresholds: { maxDiffPixels: 5, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0 } };
  const s1 = buildParitySummary([partial]);
  assert.deepEqual(s1.cells[0].thresholds, full.thresholds);
  assert.equal(Object.keys(s1.thresholds).length, 6);
  const s2 = buildParitySummary([partial, { ...full, gameId: 'h' }]);
  assert.equal(s2.thresholdsUniform, true);
});
