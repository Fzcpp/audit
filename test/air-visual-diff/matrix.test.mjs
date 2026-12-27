import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildMatrixPlan,
  normalizeGameList,
  normalizeViewportList,
  normalizeViewportSpec,
  formatViewportLabel,
  parseMatrixPairs,
  parseMatrixArgs,
  formatMatrixHelp,
  resolveMatrixOutputPaths,
  assertMatrixPathsAllowed,
  buildMatrixSummary,
  buildMatrixHtmlReport,
  runVisualDiffMatrix,
} from '../../tools/air-visual-diff/matrix.mjs';
import { UsageConfigError } from '../../tools/air-visual-diff/compare.mjs';
import { stableStringify } from '../../tools/air-visual-diff/report.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  makeOriginalTiny,
  makeAirTiny,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
} from './fixtures.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function fakeCellReport(overrides = {}) {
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
      meanAbsDiff: 0, inkMass: 0.015625, tolerance: 0, tileSize: 128,
      boundingBox: null, maskedPixels: 0, maskedDiffPixels: 0, identical: false,
    },
    reasons: [],
    ...overrides,
  };
}

test('matrix: normalizeGameList / normalizeViewportList validation edges', () => {
  assert.deepEqual(normalizeGameList(undefined), ['brick-breaker']);
  assert.deepEqual(normalizeGameList('fruit-ninja, brick-breaker'), ['fruit-ninja', 'brick-breaker']);
  assert.deepEqual(normalizeGameList(['sheep-sheep']), ['sheep-sheep']);
  assert.throws(() => normalizeGameList([]), /must not be empty/);
  assert.throws(() => normalizeGameList(''), /must not be empty/);
  assert.throws(() => normalizeGameList(['a/b']), (e) => e instanceof UsageConfigError && /gameId must match/.test(e.message));
  assert.throws(() => normalizeGameList(['brick-breaker', 'brick-breaker']), /duplicate game/);
  assert.throws(() => normalizeGameList(42), /must be a comma-separated/);

  assert.deepEqual(normalizeViewportList(undefined), [{ width: 1000, height: 900, dpr: 1 }]);
  assert.deepEqual(normalizeViewportSpec('1000x900'), { width: 1000, height: 900, dpr: 1 });
  assert.deepEqual(normalizeViewportSpec('800x600@2'), { width: 800, height: 600, dpr: 2 });
  assert.deepEqual(normalizeViewportSpec([640, 480]), { width: 640, height: 480, dpr: 1 });
  assert.deepEqual(normalizeViewportSpec({ width: 640, height: 480, dpr: 1.5 }), { width: 640, height: 480, dpr: 1.5 });
  assert.equal(formatViewportLabel({ width: 1000, height: 900, dpr: 1 }), '1000x900@1');
  assert.equal(formatViewportLabel({ width: 1000, height: 900, dpr: 1.5 }), '1000x900@1.5');
  assert.throws(() => normalizeViewportSpec('0x900@1'), /positive integer/);
  assert.throws(() => normalizeViewportSpec('1000x900@'), /WxH/);
  assert.throws(() => normalizeViewportSpec({ width: 1000, height: 900, dpr: 0 }), /dpr/);
  assert.throws(() => normalizeViewportSpec(null), /must be an object/);
  assert.throws(() => normalizeViewportList(['1000x900@1', '1000x900']), /duplicate viewport/);
  assert.throws(() => normalizeViewportList([]), /must not be empty/);
});

test('matrix: buildMatrixPlan is the sorted cartesian product', () => {
  const plan = buildMatrixPlan({
    games: ['fruit-ninja', 'brick-breaker'],
    viewports: ['1000x900@1', '800x600@2'],
  });
  assert.equal(plan.length, 4);
  assert.deepEqual(
    plan.map((c) => `${c.gameId}|${c.label}`),
    [
      'brick-breaker|800x600@2',
      'brick-breaker|1000x900@1',
      'fruit-ninja|800x600@2',
      'fruit-ninja|1000x900@1',
    ],
  );
  // Single-game alias via --game shape.
  const single = buildMatrixPlan({ gameId: 'sheep-sheep' });
  assert.deepEqual(single.map((c) => c.gameId), ['sheep-sheep']);
});

test('matrix: parseMatrixPairs normalizes keys and refuses unknown/duplicate cells', () => {
  const plan = buildMatrixPlan({ games: ['brick-breaker'], viewports: ['1000x900@1'] });
  const pairs = parseMatrixPairs(
    JSON.stringify({ 'brick-breaker|1000x900': { original: 'a.png', air: 'b.png' } }),
    plan,
  );
  assert.equal(pairs.get('brick-breaker|1000x900@1').original, 'a.png');
  assert.throws(
    () => parseMatrixPairs({ 'brick-breaker|800x600@1': { original: 'a.png', air: 'b.png' } }, plan),
    /does not match any matrix cell/,
  );
  assert.throws(
    () => parseMatrixPairs({
      'brick-breaker|1000x900@1': { original: 'a.png', air: 'b.png' },
      'brick-breaker|1000x900': { original: 'a.png', air: 'b.png' },
    }, plan),
    /duplicate pairs entry/,
  );
  assert.throws(
    () => parseMatrixPairs({ 'brick-breaker|1000x900@1': { original: 'a.png' } }, plan),
    /non-empty "original" and "air"/,
  );
  assert.throws(() => parseMatrixPairs('[bad', plan), /pairs JSON parse failed/);
  assert.throws(() => parseMatrixPairs({ nope: { original: 'a', air: 'b' } }, plan), /pairs key must be/);
});

test('matrix: buildMatrixSummary aggregates deterministically and fails closed', () => {
  const cells = [
    { gameId: 'fruit-ninja', label: '1000x900@1', viewport: { width: 1000, height: 900, dpr: 1 }, status: 'pass', report: fakeCellReport({ gameId: 'fruit-ninja' }) },
    { gameId: 'brick-breaker', label: '1000x900@1', viewport: { width: 1000, height: 900, dpr: 1 }, status: 'fail', report: fakeCellReport({ pass: false, ok: false, reasons: ['original capture failed: boom'], summary: { ...fakeCellReport().summary, diffPixels: 5, diffRatio: 0.5, inkMass: 0.9 } }) },
    { gameId: 'brick-breaker', label: '800x600@1', viewport: { width: 800, height: 600, dpr: 1 }, status: 'fail', error: 'no offline pair (fail-closed)' },
  ];
  const summary = buildMatrixSummary(cells);
  assert.equal(summary.schema, 'air-visual-diff-matrix/1');
  assert.equal(summary.pass, false);
  assert.equal(summary.cellCount, 3);
  assert.equal(summary.passedCells, 1);
  assert.equal(summary.failedCells, 2);
  assert.equal(summary.identicalCells, 0);
  assert.equal(summary.totalDiffPixels, 6);
  assert.equal(summary.maxDiffRatio, 0.5);
  assert.equal(summary.maxInkMass, 0.9);
  assert.equal(summary.worstCell, 'brick-breaker|1000x900@1');
  assert.ok(summary.reasons.some((r) => r.includes('2 of 3')));
  // Sorted by (gameId, width, height, dpr).
  assert.deepEqual(
    summary.cells.map((c) => `${c.gameId}|${c.label}`),
    ['brick-breaker|800x600@1', 'brick-breaker|1000x900@1', 'fruit-ninja|1000x900@1'],
  );
  // Reversed input order must produce byte-identical output.
  const reversed = buildMatrixSummary([...cells].reverse());
  assert.equal(stableStringify(reversed), stableStringify(summary));

  const empty = buildMatrixSummary([]);
  assert.equal(empty.pass, false);
  assert.equal(empty.cellCount, 0);
  assert.equal(empty.worstCell, null);
  assert.equal(empty.totalDiffPixels, 0);

  const allPass = buildMatrixSummary([
    { gameId: 'brick-breaker', label: '1000x900@1', viewport: { width: 1000, height: 900, dpr: 1 }, status: 'pass', report: fakeCellReport({ summary: { ...fakeCellReport().summary, identical: true, diffPixels: 0 } }) },
  ]);
  assert.equal(allPass.pass, true);
  assert.equal(allPass.identicalCells, 1);
  assert.deepEqual(allPass.reasons, []);

  const html = buildMatrixHtmlReport(summary);
  assert.ok(html.includes('air-visual-diff-matrix/1'));
  assert.ok(html.includes('brick-breaker'));
  assert.ok(html.includes('windowValid=false'));
});

test('matrix: parseMatrixArgs covers games/viewports/= forms and rejects unknowns', () => {
  const opts = parseMatrixArgs([
    '--games', 'brick-breaker,fruit-ninja',
    '--viewports=1000x900@1,800x600@2',
    '--tolerance', '4',
    '--mask', '1,2,3,4',
    '--no-air',
  ]);
  assert.equal(opts.games, 'brick-breaker,fruit-ninja');
  assert.equal(opts.viewports, '1000x900@1,800x600@2');
  assert.equal(opts.tolerance, 4);
  assert.deepEqual(opts.maskRegions, ['1,2,3,4']);
  assert.equal(opts.noAir, true);
  assert.throws(() => parseMatrixArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseMatrixArgs(['--games']), /missing value/);
  assert.ok(formatMatrixHelp().includes('--games'));
  assert.ok(formatMatrixHelp().includes('--pairs'));
});

test('matrix: capture mode runs every cell through injected fakes (no Chrome) and writes deterministic summary', async () => {
  await withTempDir('air-visual-diff-matrix-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'matrix');
    const seen = [];
    const result = await runVisualDiffMatrix({
      games: ['brick-breaker', 'fruit-ninja'],
      viewports: ['1000x900@1', '800x600@1'],
      outDir,
      tileSize: 4,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async (opts) => { seen.push(['orig', opts.gameId, opts.width]); return makeFakeCaptureResult(); },
      captureAirFn: async (opts) => { seen.push(['air', opts.gameId]); return makeFakeAirCaptureResult(); },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.summary.pass, true);
    assert.equal(result.summary.cellCount, 4);
    assert.equal(result.summary.passedCells, 4);
    assert.equal(result.summary.totalDiffPixels, 4);
    assert.equal(seen.length, 8);
    // Per-cell artifacts under <outDir>/<gameId>/<label>/.
    for (const gameId of ['brick-breaker', 'fruit-ninja']) {
      for (const label of ['1000x900@1', '800x600@1']) {
        assert.equal(fs.existsSync(path.join(outDir, gameId, label, 'report.json')), true, `${gameId}/${label}`);
        assert.equal(fs.existsSync(path.join(outDir, gameId, label, 'diff.png')), true);
      }
    }
    assert.equal(fs.existsSync(path.join(outDir, 'matrix-report.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'matrix-report.html')), true);
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'matrix-report.json'), 'utf8'));
    assert.equal(written.schema, 'air-visual-diff-matrix/1');
    assert.deepEqual(written.cells.map((c) => `${c.gameId}|${c.label}`), [
      'brick-breaker|800x600@1',
      'brick-breaker|1000x900@1',
      'fruit-ninja|800x600@1',
      'fruit-ninja|1000x900@1',
    ]);
    const firstBytes = fs.readFileSync(path.join(outDir, 'matrix-report.json'), 'utf8');
    // Second identical run: byte-identical matrix summary (deterministic).
    const again = await runVisualDiffMatrix({
      games: ['brick-breaker', 'fruit-ninja'],
      viewports: ['1000x900@1', '800x600@1'],
      outDir,
      tileSize: 4,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(again.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(outDir, 'matrix-report.json'), 'utf8'), firstBytes);
  });
});

test('matrix: one failing cell fails the matrix but remaining cells still run', async () => {
  await withTempDir('air-visual-diff-matrix-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'matrix');
    let airCalls = 0;
    const result = await runVisualDiffMatrix({
      games: ['brick-breaker', 'fruit-ninja'],
      viewports: ['1000x900@1'],
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async (opts) => makeFakeCaptureResult(),
      captureAirFn: async (opts) => {
        airCalls += 1;
        if (opts.gameId === 'brick-breaker') {
          return { ...makeFakeAirCaptureResult(), ok: false, exitCode: 1, report: { pass: false }, error: 'air sample runner failed (exit 1)' };
        }
        return makeFakeAirCaptureResult();
      },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.summary.pass, false);
    assert.equal(result.summary.failedCells, 1);
    assert.equal(result.summary.passedCells, 1);
    assert.equal(airCalls, 2, 'second cell must still run after the first fails');
    assert.equal(result.summary.worstCell, 'brick-breaker|1000x900@1');
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'matrix-report.json'), 'utf8'));
    assert.equal(written.pass, false);
    assert.ok(written.cells[0].reasons.some((r) => r.includes('air sample failed')));
  });
});

test('matrix: offline pairs mode diffs existing PNGs; missing pair fails closed without Chrome', async () => {
  await withTempDir('air-visual-diff-matrix-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'matrix');
    const pairs = JSON.stringify({
      'brick-breaker|1000x900@1': { original: originalPath, air: airPath },
    });
    let captureCalled = false;
    const result = await runVisualDiffMatrix({
      games: ['brick-breaker', 'fruit-ninja'],
      viewports: ['1000x900@1'],
      outDir,
      pairs,
    }, {
      captureOriginalFn: async () => { captureCalled = true; throw new Error('must not capture in offline matrix'); },
    });
    assert.equal(captureCalled, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.summary.passedCells, 1);
    assert.equal(result.summary.failedCells, 1);
    assert.equal(result.summary.totalDiffPixels, 1);
    const missing = result.summary.cells.find((c) => c.gameId === 'fruit-ninja');
    assert.ok(missing.reasons.some((r) => r.includes('no offline pair')));
    assert.equal(fs.existsSync(path.join(outDir, 'brick-breaker', '1000x900@1', 'report.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'fruit-ninja', '1000x900@1', 'report.json')), false);
  });
});

test('matrix: usage refusals write nothing and never capture (duplicates, reports/, collisions, single-cell flags)', async () => {
  await withTempDir('air-visual-diff-matrix-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'matrix');
    let captureCalled = false;
    const deps = {
      captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      captureAirFn: async () => makeFakeAirCaptureResult(),
    };
    await assert.rejects(
      () => runVisualDiffMatrix({ games: ['brick-breaker', 'brick-breaker'], outDir }, deps),
      (e) => e instanceof UsageConfigError && /duplicate game/.test(e.message),
    );
    await assert.rejects(
      () => runVisualDiffMatrix({ games: ['brick-breaker'], viewports: ['1000x900@1', '1000x900'], outDir }, deps),
      /duplicate viewport/,
    );
    await assert.rejects(
      () => runVisualDiffMatrix({ games: ['brick-breaker'], outDir: path.join(tmpDir, 'reports', 'matrix') }, deps),
      /reports/,
    );
    await assert.rejects(
      () => runVisualDiffMatrix({ games: ['brick-breaker'], outDir, originalPath: 'x.png', airPath: 'y.png' }, deps),
      /single-cell options/,
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(path.join(outDir, 'matrix-report.json')), false);

    // Matrix report path colliding with a per-cell target is refused pre-flight.
    const plan = buildMatrixPlan({ games: ['brick-breaker'], viewports: ['1000x900@1'] });
    const colliding = resolveMatrixOutputPaths(
      { games: ['brick-breaker'], viewports: ['1000x900@1'], outDir, matrixReportPath: path.join(outDir, 'brick-breaker', '1000x900@1', 'report.json') },
      plan,
    );
    assert.throws(() => assertMatrixPathsAllowed({ games: ['brick-breaker'] }, colliding), /colliding matrix output/);
  });
});

test('matrix: per-cell airRunnerReportPath override reaches runCompareFn and captureAirFn distinctly (G2)', async () => {
  await withTempDir('air-visual-diff-matrix-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'matrix');
    const compareCalls = [];
    const airReportPaths = [];
    const fakeRunCompare = async (opts) => {
      compareCalls.push({ gameId: opts.gameId, width: opts.width, airRunnerReportPath: opts.airRunnerReportPath, url: opts.url });
      return { report: fakeCellReport({ gameId: opts.gameId }) };
    };
    const result = await runVisualDiffMatrix({
      games: ['brick-breaker'],
      viewports: ['1000x900@1', '800x600@1'],
      outDir,
      url: 'http://example.test/page',
    }, { runCompareFn: fakeRunCompare });
    assert.equal(result.exitCode, 0);
    assert.equal(compareCalls.length, 2);
    const expected = [
      path.join(outDir, 'brick-breaker', '800x600@1', 'air-sample-report.json'),
      path.join(outDir, 'brick-breaker', '1000x900@1', 'air-sample-report.json'),
    ];
    assert.deepEqual(compareCalls.map((c) => c.airRunnerReportPath), expected);
    assert.notEqual(compareCalls[0].airRunnerReportPath, compareCalls[1].airRunnerReportPath);
    assert.deepEqual(compareCalls.map((c) => c.url), ['http://example.test/page', 'http://example.test/page']);

    // The override must also survive the real compare into the AIR capture.
    airReportPaths.length = 0;
    const viaCompare = await runVisualDiffMatrix({
      games: ['brick-breaker'],
      viewports: ['1000x900@1', '800x600@1'],
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async (opts) => { airReportPaths.push(opts.reportPath); return makeFakeAirCaptureResult(); },
    });
    assert.equal(viaCompare.exitCode, 0);
    assert.deepEqual(airReportPaths, expected);
  });
});

test('matrix: parseMatrixArgs positional outDir alias conflicts with --out-dir; help documents flags', () => {
  assert.equal(parseMatrixArgs(['some/out']).outDir, 'some/out');
  assert.throws(
    () => parseMatrixArgs(['some/out', '--out-dir', 'other/out']),
    /both given; pass only one/,
  );
  const help = formatMatrixHelp();
  assert.ok(help.includes('--url'));
  assert.ok(help.includes('--report'));
  assert.ok(help.includes('--html'));
  assert.ok(help.includes('Positional alias'));
});

test('matrix: 1500-cell plan + summary stays linear (no quadratic blowup)', () => {
  const games = Array.from({ length: 50 }, (_, i) => `game-${i}`);
  const viewports = Array.from({ length: 30 }, (_, i) => `${640 + i}x${480 + i}@1`);
  const start = process.cpuUsage();
  const plan = buildMatrixPlan({ games, viewports });
  const cells = plan.map((c) => ({
    gameId: c.gameId, label: c.label, viewport: c.viewport, status: 'pass',
    report: fakeCellReport({ gameId: c.gameId }),
  }));
  const summary = buildMatrixSummary(cells);
  const elapsed = process.cpuUsage(start);
  const elapsedMs = (elapsed.user + elapsed.system) / 1000;
  assert.equal(plan.length, 1500);
  assert.equal(summary.cellCount, 1500);
  assert.equal(summary.passedCells, 1500);
  assert.equal(summary.totalDiffPixels, 1500);
  assert.ok(elapsedMs < 2000, `plan+summary took ${elapsedMs.toFixed(1)}ms (quadratic suspected)`);
});
