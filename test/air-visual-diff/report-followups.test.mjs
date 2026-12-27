import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  computeVisualDiff,
  countHotspotTiles,
  aggregateTopRegions,
  encodeImagePng,
} from '../../tools/air-visual-diff/diff.mjs';
import {
  buildVisualDiffReport,
  buildVisualDiffMarkdownReport,
  resolveVisualDiffThresholds,
  evaluateVisualDiffThresholds,
  DEFAULT_VISUAL_DIFF_THRESHOLDS,
} from '../../tools/air-visual-diff/report.mjs';
import {
  buildMatrixSummary,
  buildMatrixMarkdownReport,
  sortMatrixCells,
  runVisualDiffMatrix,
  parseMatrixArgs,
} from '../../tools/air-visual-diff/matrix.mjs';
import {
  buildBaseline,
  serializeBaseline,
  parseBaseline,
  writeBaseline,
  readBaseline,
  compareToBaseline,
  baselineCellKey,
} from '../../tools/air-visual-diff/baseline.mjs';
import { makeOriginalTiny, makeAirTiny, makeImage, makeFakeCaptureResult, makeFakeAirCaptureResult } from './fixtures.mjs';

function reportInput(overrides = {}) {
  const original = makeOriginalTiny();
  const air = makeAirTiny();
  const diff = computeVisualDiff(original, air, { tileSize: 4 });
  return {
    original,
    air,
    originalBytes: encodeImagePng(original),
    airBytes: encodeImagePng(air),
    diff,
    meta: { gameId: 'brick-breaker', viewport: { width: 8, height: 8, dpr: 1 } },
    ...overrides,
  };
}

function fakeMatrixReport(overrides = {}) {
  return {
    schema: 'air-visual-diff/1',
    schemaVersion: 1,
    pass: true,
    ok: true,
    windowValid: false,
    perfClaim: false,
    gameId: 'brick-breaker',
    summary: {
      width: 8, height: 8, totalPixels: 64, countedPixels: 64,
      diffPixels: 1, diffRatio: 1 / 64, maxChannelDiff: 255,
      meanAbsDiff: 0, inkMass: 0.015625, tolerance: 0, tileSize: 4,
      boundingBox: null, maskedPixels: 0, maskedDiffPixels: 0, hotspotTiles: 1, identical: false,
    },
    topRegions: [{ index: 3, column: 1, row: 1, x: 4, y: 4, width: 4, height: 4, diffPixels: 1, diffRatio: 1 / 16, maxChannelDiff: 255, inkMass: 0.25 }],
    tiles: [{ index: 0, diffPixels: 0 }, { index: 3, diffPixels: 1 }],
    reasons: [],
    ...overrides,
  };
}

test('followups: threshold ladder is opt-in and strict-by-default', () => {
  assert.equal(resolveVisualDiffThresholds(undefined).thresholds, null);
  assert.equal(resolveVisualDiffThresholds(null).thresholds, null);
  assert.deepEqual(DEFAULT_VISUAL_DIFF_THRESHOLDS, {
    maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0,
  });
  assert.deepEqual(resolveVisualDiffThresholds({}).thresholds, { ...DEFAULT_VISUAL_DIFF_THRESHOLDS });
  assert.deepEqual(resolveVisualDiffThresholds({ bogus: 1 }).problems, ['unknown threshold key: bogus']);
  assert.ok(resolveVisualDiffThresholds({ maxDiffPixels: -1 }).problems.some((p) => p.includes('maxDiffPixels')));
  assert.ok(resolveVisualDiffThresholds({ maxHotspotTiles: 1.5 }).problems.some((p) => p.includes('maxHotspotTiles')));
  assert.ok(resolveVisualDiffThresholds({ tolerance: 300 }).problems.some((p) => p.includes('tolerance')));
  assert.ok(resolveVisualDiffThresholds('nope').problems.some((p) => p.includes('plain object')));

  // Without thresholds the report is unchanged and passes (pipeline pass).
  const plain = buildVisualDiffReport(reportInput());
  assert.equal(plain.pass, true);
  assert.equal(plain.thresholds, null);
  assert.equal(plain.thresholdVerdict, null);
  assert.equal(plain.summary.hotspotTiles, 1);

  // Strict defaults fail closed with pixel-gate reasons in the report.
  const strict = buildVisualDiffReport(reportInput({ thresholds: {} }));
  assert.equal(strict.pass, false);
  assert.equal(strict.thresholdVerdict.pass, false);
  assert.ok(strict.reasons.some((r) => r.includes('pixel gate: diffPixels')));
  assert.ok(strict.reasons.some((r) => r.includes('hotspot tiles')));

  // Loose budgets that cover the measured numbers pass the ladder.
  const loose = buildVisualDiffReport(reportInput({
    thresholds: { maxDiffPixels: 1, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 4 },
  }));
  assert.equal(loose.thresholdVerdict.pass, true);
  assert.equal(loose.pass, true);

  // Tolerance mismatch between diff and ladder fails closed.
  const diff = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), { tolerance: 5, tileSize: 4 });
  const verdict = evaluateVisualDiffThresholds(diff, resolveVisualDiffThresholds({}).thresholds);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some((r) => r.includes('disagrees with threshold tolerance')));
  assert.equal(evaluateVisualDiffThresholds(null, resolveVisualDiffThresholds({}).thresholds).pass, false);
});

test('followups: per-cell Markdown report is deterministic and escaped', () => {
  const md = buildVisualDiffMarkdownReport(reportInput());
  assert.ok(md.startsWith('# AIR visual diff — brick-breaker'));
  assert.ok(md.includes('| diffPixels | 1 |'));
  assert.ok(md.includes('## Top diff regions'));
  assert.ok(md.includes('| hotspotTiles | 1 |'));
  assert.ok(md.includes('windowValid=false'));
  assert.equal(md, buildVisualDiffMarkdownReport(reportInput()));
  const evil = buildVisualDiffMarkdownReport({
    ...reportInput(),
    meta: { gameId: 'a|b\nc', viewport: { width: 8, height: 8, dpr: 1 } },
  });
  assert.ok(!evil.includes('a|b\nc'));
  const empty = buildVisualDiffMarkdownReport({});
  assert.ok(empty.includes('summary: missing'));
  assert.ok(empty.includes('no differing tiles'));
});

test('followups: hotspot counting tolerates malformed tiles', () => {
  assert.equal(countHotspotTiles({ tiles: [{ diffPixels: 2 }, { diffPixels: 0 }, null, { diffPixels: 'x' }] }), 1);
  assert.equal(countHotspotTiles(null), 0);
  assert.equal(countHotspotTiles({}), 0);
  const diff = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), { tileSize: 4 });
  assert.equal(countHotspotTiles(diff), 1);
});

test('followups: aggregateTopRegions ranks deterministically regardless of input order', () => {
  const cells = [
    { gameId: 'b-game', label: '8x8@1', topRegions: [{ index: 1, row: 0, column: 1, x: 4, y: 0, width: 4, height: 4, diffPixels: 5, diffRatio: 0.5, maxChannelDiff: 100, inkMass: 0.5 }] },
    { gameId: 'a-game', label: '8x8@1', topRegions: [{ index: 0, row: 0, column: 0, x: 0, y: 0, width: 4, height: 4, diffPixels: 5, diffRatio: 0.5, maxChannelDiff: 100, inkMass: 0.5 }] },
    { gameId: 'a-game', label: '8x8@1', topRegions: [{ index: 9, row: 2, column: 0, x: 0, y: 8, width: 4, height: 4, diffPixels: 9, diffRatio: 0.9, maxChannelDiff: 10, inkMass: 0.1 }] },
  ];
  const forward = aggregateTopRegions(cells);
  const reversed = aggregateTopRegions([...cells].reverse());
  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward.map((r) => r.gameId), ['a-game', 'a-game', 'b-game']);
  assert.deepEqual(aggregateTopRegions(cells, 0), []);
  assert.equal(aggregateTopRegions(cells, 2).length, 2);
  assert.deepEqual(aggregateTopRegions([]), []);
  assert.deepEqual(aggregateTopRegions([{ gameId: 'x', topRegions: 'nope' }]), []);
});

test('followups: matrix summary aggregates top regions and Markdown renders deterministically', () => {
  const cells = [
    { gameId: 'fruit-ninja', label: '1000x900@1', viewport: { width: 1000, height: 900, dpr: 1 }, status: 'pass', report: fakeMatrixReport({ gameId: 'fruit-ninja' }) },
    { gameId: 'brick-breaker', label: '800x600@1', viewport: { width: 800, height: 600, dpr: 1 }, status: 'pass', report: fakeMatrixReport({ gameId: 'brick-breaker', summary: { ...fakeMatrixReport().summary, diffPixels: 3, hotspotTiles: 2 } }) },
  ];
  const summary = buildMatrixSummary(cells);
  assert.equal(summary.totalHotspotTiles, 3);
  assert.equal(summary.cells.find((c) => c.gameId === 'brick-breaker').topRegionCount, 1);
  assert.equal(summary.aggregatedTopRegions.length, 2);
  assert.equal(summary.aggregatedTopRegions[0].gameId, 'brick-breaker');
  const md = buildMatrixMarkdownReport(summary);
  assert.ok(md.includes('# AIR visual diff matrix'));
  assert.ok(md.includes('## Aggregated top regions'));
  assert.ok(md.includes('| brick-breaker | 800x600@1 |'));
  assert.equal(md, buildMatrixMarkdownReport(buildMatrixSummary([...cells].reverse())));
  const emptyMd = buildMatrixMarkdownReport(buildMatrixSummary([]));
  assert.ok(emptyMd.includes('no cells'));
  assert.ok(emptyMd.includes('no differing tiles'));
});

test('followups: sortMatrixCells is deterministic and does not mutate input', () => {
  const input = [
    { gameId: 'b-game', label: '1000x900@1', viewport: { width: 1000, height: 900, dpr: 1 } },
    { gameId: 'a-game', label: '1000x900@1', viewport: { width: 1000, height: 900, dpr: 1 } },
    { gameId: 'a-game', label: '800x600@2', viewport: { width: 800, height: 600, dpr: 2 } },
    { gameId: 'a-game', label: '800x600@1', viewport: { width: 800, height: 600, dpr: 1 } },
    { gameId: 'a-game', label: '800x600@1', viewport: { width: 800, height: 600, dpr: 1 } },
  ];
  const sorted = sortMatrixCells(input);
  assert.deepEqual(sorted.map((c) => `${c.gameId}|${c.label}`), [
    'a-game|800x600@1', 'a-game|800x600@1', 'a-game|800x600@2', 'a-game|1000x900@1', 'b-game|1000x900@1',
  ]);
  assert.equal(input[0].gameId, 'b-game');
  assert.deepEqual(sortMatrixCells(null), []);
});

test('followups: matrix run forwards thresholds and writes Markdown summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-followups-'));
  try {
    const outDir = path.join(dir, 'out', 'matrix');
    const seenThresholds = [];
    const result = await runVisualDiffMatrix({
      games: ['brick-breaker'],
      viewports: ['1000x900@1'],
      outDir,
      ignoreBrowserLocks: true,
      tileSize: 4,
      thresholds: { maxDiffPixels: 0 },
    }, {
      runCompareFn: async (opts) => {
        seenThresholds.push(opts.thresholds ? { ...opts.thresholds } : null);
        const report = buildVisualDiffReport(reportInput({ thresholds: opts.thresholds }));
        return { report };
      },
    });
    assert.deepEqual(seenThresholds, [{ maxDiffPixels: 0 }]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.summary.pass, false);
    assert.ok(fs.existsSync(path.join(outDir, 'matrix-report.md')));
    assert.ok(fs.readFileSync(path.join(outDir, 'matrix-report.md'), 'utf8').includes('# AIR visual diff matrix'));
    assert.ok(result.markdown.includes('# AIR visual diff matrix'));
    assert.ok(result.outPaths.markdownPath.endsWith('matrix-report.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('followups: matrix args parse threshold and markdown flags', () => {
  const opts = parseMatrixArgs(['--max-diff-pixels', '3', '--max-ink-mass=0.1', '--markdown', 'out/summary.md']);
  assert.deepEqual(opts.thresholds, { maxDiffPixels: 3, maxInkMass: 0.1 });
  assert.equal(opts.matrixMarkdownPath, 'out/summary.md');
});

test('followups: baseline build, serialize, parse and compare round-trip', () => {
  const report = buildVisualDiffReport(reportInput());
  const base = buildBaseline([report]);
  assert.deepEqual(Object.keys(base.entries), ['brick-breaker|8x8@1']);
  const text = serializeBaseline(base);
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(parseBaseline(text), base);
  assert.equal(baselineCellKey('brick-breaker', { width: 8, height: 8, dpr: 1 }), 'brick-breaker|8x8@1');
  assert.equal(baselineCellKey('', { width: 8, height: 8, dpr: 1 }), null);
  assert.equal(baselineCellKey('brick-breaker', null), null);
  assert.throws(() => parseBaseline('[bad'), /parse failed/);
  assert.throws(() => parseBaseline('{"schema":"other","entries":{}}'), /unsupported baseline schema/);

  const same = compareToBaseline([report], base);
  assert.equal(same.pass, true);
  assert.equal(same.cells[0].status, 'match');

  const other = buildVisualDiffReport({
    original: makeOriginalTiny(),
    air: makeOriginalTiny(),
    diff: computeVisualDiff(makeOriginalTiny(), makeOriginalTiny()),
    meta: { gameId: 'brick-breaker', viewport: { width: 8, height: 8, dpr: 1 } },
  });
  const drift = compareToBaseline([other], base);
  assert.equal(drift.pass, false);
  assert.equal(drift.cells[0].status, 'drift');
  assert.ok(drift.reasons.some((r) => r.includes('diffPixels')));

  const missing = compareToBaseline([report], buildBaseline([]));
  assert.equal(missing.pass, false);
  assert.equal(missing.cells[0].status, 'missing');
  assert.equal(compareToBaseline([], base).pass, false);

  // Matrix summary input flattens its cells into baseline entries.
  const summary = buildMatrixSummary([
    { gameId: 'brick-breaker', label: '8x8@1', viewport: { width: 8, height: 8, dpr: 1 }, status: 'pass', report },
  ]);
  assert.deepEqual(Object.keys(buildBaseline(summary).entries), ['brick-breaker|8x8@1']);
});

test('followups: baseline file helpers guard paths and aliasing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-baseline-'));
  try {
    const report = buildVisualDiffReport(reportInput());
    const base = buildBaseline([report]);
    const outDir = path.join(dir, 'out');
    const target = path.join(outDir, 'baseline.json');
    const written = writeBaseline(target, base);
    assert.equal(written.entryCount, 1);
    assert.deepEqual(readBaseline(target), base);
    assert.throws(() => writeBaseline(path.join(dir, 'reports', 'baseline.json'), base), /reports/);
    assert.throws(
      () => writeBaseline(target, base, { matrixReportPath: target }),
      /aliases matrix report/,
    );
    assert.throws(() => readBaseline(path.join(outDir, 'missing.json')), /unreadable/);
    assert.throws(() => writeBaseline('', base), /non-empty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('followups: identical images pass strict thresholds and baseline match', () => {
  const original = makeImage(4, 4, () => [12, 34, 56, 255]);
  const diff = computeVisualDiff(original, original);
  const report = buildVisualDiffReport({
    original,
    air: original,
    diff,
    meta: { gameId: 'brick-breaker', viewport: { width: 4, height: 4, dpr: 1 } },
    thresholds: {},
  });
  assert.equal(report.pass, true);
  assert.equal(report.thresholdVerdict.pass, true);
  assert.equal(report.summary.identical, true);
  assert.equal(report.summary.hotspotTiles, 0);
  const base = buildBaseline([report]);
  assert.equal(compareToBaseline([report], base).pass, true);
  void makeFakeCaptureResult;
  void makeFakeAirCaptureResult;
  void makeAirTiny;
});
