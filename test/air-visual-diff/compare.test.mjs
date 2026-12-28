import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  parseCompareArgs,
  formatCompareHelp,
  resolveCompareOutputPaths,
  assertComparePathsAllowed,
  runVisualDiffCompare,
  UsageConfigError,
} from '../../tools/air-visual-diff/compare.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  makeOriginalTiny,
  makeAirTiny,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
} from './fixtures.mjs';

function shortPathFor(targetPath) {
  if (process.platform !== 'win32') return null;
  try {
    const res = spawnSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${targetPath}") do @echo %~sI`], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    if (res.status !== 0) return null;
    const line = String(res.stdout || '').trim().split(/\r?\n/)[0].trim();
    return line.length > 0 ? line : null;
  } catch {
    return null;
  }
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('compare: parseCompareArgs covers mask/out flags, = forms, and rejects unknowns', () => {
  const opts = parseCompareArgs([
    '--game', 'fruit-ninja',
    '--out-dir=out/custom',
    '--tolerance', '4',
    '--tile-size', '32',
    '--top-regions', '3',
    '--mask', '1,2,3,4',
    '--mask=5,5,2,2',
    '--no-air',
    '--width', '800',
    '--dpr', '2',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.outDir, 'out/custom');
  assert.equal(opts.tolerance, 4);
  assert.equal(opts.tileSize, 32);
  assert.equal(opts.topRegions, 3);
  assert.deepEqual(opts.maskRegions, ['1,2,3,4', '5,5,2,2']);
  assert.equal(opts.noAir, true);
  assert.equal(opts.width, 800);
  assert.equal(opts.dpr, 2);
  assert.throws(() => parseCompareArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseCompareArgs(['--game']), /missing value/);
  assert.ok(formatCompareHelp().includes('--mask'));
});

test('compare: resolveCompareOutputPaths defaults under out/air-visual-diff/<game>', () => {
  const paths = resolveCompareOutputPaths({ gameId: 'brick-breaker' });
  assert.ok(paths.outDir.endsWith(path.join('out', 'air-visual-diff', 'brick-breaker')));
  assert.equal(path.basename(paths.reportPath), 'report.json');
  assert.equal(path.basename(paths.htmlPath), 'report.html');
  assert.equal(path.basename(paths.originalOutPath), 'original.png');
  assert.equal(path.basename(paths.airOutPath), 'air.png');
  assert.equal(path.basename(paths.diffOutPath), 'diff.png');
  const custom = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir: 'C:/tmp/out/custom' });
  assert.equal(custom.reportPath, path.resolve('C:/tmp/out/custom/report.json'));
});

test('compare: assertComparePathsAllowed refuses reports/, non-out and input aliasing', () => {
  assert.throws(
    () => assertComparePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/reports/diff' }),
    /reports/,
  );
  assert.throws(
    () => assertComparePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/somewhere' }),
    /outside an out\/|\/out\//,
  );
  const inputPath = 'C:/x/out/original.png';
  assert.throws(
    () => assertComparePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/diff',
      originalPath: inputPath,
      airPath: 'C:/x/out/air.png',
      originalOutPath: inputPath,
    }),
    /refusing to overwrite/,
  );
});

test('compare: offline mode diffs existing PNGs and writes report.json/report.html/diff.png', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');

    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
      tileSize: 4,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.summary.diffPixels, 1);
    assert.equal(result.report.summary.identical, false);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.existsSync(result.outPaths.htmlPath), true);
    assert.equal(fs.existsSync(result.outPaths.diffOutPath), true);
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.schema, 'air-visual-diff/1');
    assert.equal(written.summary.diffPixels, 1);
    const html = fs.readFileSync(result.outPaths.htmlPath, 'utf8');
    assert.ok(html.includes('air-visual-diff/1') || html.includes('Top diff regions'));
    // Offline inputs are read-only: never overwritten by outputs.
    assert.equal(fs.readFileSync(originalPath).equals(encodePng(makeOriginalTiny())), true);
  });
});

test('compare: offline mode with only one input is a usage refusal (nothing written)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const only = path.join(tmpDir, 'out', 'only.png');
    fs.mkdirSync(path.dirname(only), { recursive: true });
    fs.writeFileSync(only, encodePng(makeOriginalTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');
    await assert.rejects(
      () => runVisualDiffCompare({ gameId: 'brick-breaker', originalPath: only, outDir }),
      /must be given together/,
    );
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

test('compare: capture mode uses injected capture fakes and writes all artifacts', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    let originalOpts = null;
    let airOpts = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      tileSize: 4,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async (opts) => {
        originalOpts = opts;
        return makeFakeCaptureResult();
      },
      captureAirFn: async (opts) => {
        airOpts = opts;
        return makeFakeAirCaptureResult();
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.summary.diffPixels, 1);
    assert.equal(originalOpts.gameId, 'brick-breaker');
    assert.equal(airOpts.gameId, 'brick-breaker');
    for (const p of [result.outPaths.originalOutPath, result.outPaths.airOutPath, result.outPaths.diffOutPath, result.outPaths.reportPath, result.outPaths.htmlPath]) {
      assert.equal(fs.existsSync(p), true, p);
    }
    // JSON + HTML identical-content determinism: second run byte-identical report.
    const firstReport = fs.readFileSync(result.outPaths.reportPath, 'utf8');
    const second = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      tileSize: 4,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(second.exitCode, 0);
    assert.equal(fs.readFileSync(result.outPaths.reportPath, 'utf8'), firstReport);
  });
});

test('compare: --no-air capture smoke is original-only with null parity (M997 self-diff trap removed)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
    });
    assert.equal(result.exitCode, 0);
    // M997: the old self-diff assertions (summary.identical===true,
    // diffPixels===0, mode 'capture-original-only') pinned the trap that
    // made surveys mistake orig/report.json for passing AIR parity; they
    // are replaced by the original-only contract below.
    assert.equal(result.report.mode, 'original-only');
    assert.equal(result.report.summary, null);
    assert.equal(result.report.identical, null);
    assert.equal(result.report.diffPixels, null);
    assert.equal(result.report.diffRatio, null);
    assert.equal(result.report.airParity, null);
    assert.ok(typeof result.report.note === 'string' && result.report.note.includes('original-only'));
    assert.equal(result.report.capture.original.mode, 'original-only');
    assert.equal(result.report.capture.air.mode, 'original-only');
    assert.equal(result.report.images.air.present, false);
    assert.equal(result.report.images.overlay.present, false);
    assert.equal(result.report.images.triptych.present, false);
    assert.equal(result.airBytes, null);
    assert.equal(result.overlayBytes, null);
    assert.equal(result.triptychBytes, null);
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), true);
    assert.equal(fs.existsSync(result.outPaths.airOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.diffOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.triptychOutPath), false);
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.mode, 'original-only');
    assert.equal(written.summary, null);
    assert.equal(written.identical, null);
    assert.equal(written.pass, true);
    assert.ok(!fs.readFileSync(result.outPaths.htmlPath, 'utf8').includes('pixel-identical'));
  });
});

test('compare: capture failure fails closed (exit 1) but still writes the report', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({ ...makeFakeCaptureResult(), ok: false, screenshotBytes: null, error: 'chrome missing' }),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.ok(result.report.reasons.some((r) => r.includes('original capture failed')));
    assert.ok(fs.existsSync(result.outPaths.reportPath));
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.pass, false);
  });
});

test('compare: reports/ output is refused before any capture runs (exit-2 class)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    let captureCalled = false;
    await assert.rejects(
      () => runVisualDiffCompare({
        gameId: 'brick-breaker',
        outDir: path.join(tmpDir, 'reports', 'diff'),
      }, {
        captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      }),
      /reports/,
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'reports', 'diff', 'report.json')), false);
  });
});

test('compare: mask regions flow through to the diff and HTML', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
      tileSize: 4,
      maskRegions: ['5,5,1,1'],
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.summary.diffPixels, 0);
    assert.equal(result.report.summary.maskedDiffPixels, 1);
    // Pixels do differ under the mask, so the run is not pixel-identical even
    // though the counted diff is zero.
    assert.equal(result.report.summary.identical, false);
    const html = fs.readFileSync(result.outPaths.htmlPath, 'utf8');
    assert.ok(html.includes('maskedDiffPixels'));
  });
});

test('compare: size-mismatched offline inputs fail closed into the report', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    // 4x4 air image vs 8x8 original -> RangeError captured as a diff failure.
    const small = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(0) };
    fs.writeFileSync(airPath, encodePng(small));
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
    });
    assert.equal(result.exitCode, 1);
    assert.ok(result.report.reasons.some((r) => r.includes('visual diff failed')));
    assert.ok(fs.existsSync(result.outPaths.reportPath));
  });
});

test('compare: failed AIR run carrying screenshot bytes fails closed (exit 1, pass false)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const airBytesPng = encodePng(makeAirTiny());
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => ({
        ok: false,
        exitCode: 1,
        screenshotBytes: airBytesPng,
        screenshotPath: path.join(outDir, 'air.png'),
        reportPath: path.join(outDir, 'air-report.json'),
        report: { pass: false },
        error: 'air sample runner failed (exit 1)',
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.report.ok, false);
    assert.equal(result.airBytes, null);
    assert.equal(result.report.summary, null);
    assert.ok(result.report.reasons.some((r) => r.includes('air sample failed')));
    assert.ok(result.report.reasons.some((r) => r.includes('air sample runner failed (exit 1)')));
    assert.equal(result.report.capture.air.ok, false);
    assert.equal(result.report.capture.air.exitCode, 1);
    assert.equal(result.report.capture.air.samplePass, false);
    assert.equal(fs.existsSync(result.outPaths.airOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.diffOutPath), false);
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.pass, false);

    // ok:true with a non-zero exit code or failing sample report also fails closed.
    const badExit = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => ({
        ...makeFakeAirCaptureResult(),
        exitCode: 2,
        report: { pass: true },
      }),
    });
    assert.equal(badExit.exitCode, 1);
    assert.equal(badExit.report.pass, false);
    assert.ok(badExit.report.reasons.some((r) => r.includes('runner exit code 2')));

    const sampleFail = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => ({
        ...makeFakeAirCaptureResult(),
        exitCode: 0,
        report: { pass: false },
      }),
    });
    assert.equal(sampleFail.exitCode, 1);
    assert.equal(sampleFail.report.pass, false);
    assert.ok(sampleFail.report.reasons.some((r) => r.includes('sample report pass !== true')));
  });
});

test('compare: original capture not ok with partial bytes fails closed (--no-air)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({
        ...makeFakeCaptureResult(),
        ok: false,
        error: 'CDP crashed mid-way',
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.originalBytes, null);
    assert.equal(result.airBytes, null);
    assert.ok(result.report.reasons.some((r) => r.includes('original capture failed')));
    assert.ok(result.report.reasons.some((r) => r.includes('CDP crashed mid-way')));
    assert.equal(result.report.capture.original.ok, false);
    assert.equal(result.report.capture.original.error, 'CDP crashed mid-way');
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), false);
  });
});

test('compare: timeout, pageErrors and console errors fail closed and are preserved in report.capture', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({
        ...makeFakeCaptureResult(),
        ok: true,
        timedOut: true,
        pageErrors: [{ text: 'TypeError: boom', url: 'http://127.0.0.1/', lineNumber: 1, columnNumber: 2 }],
        consoleMessages: [{ type: 'error', text: 'ReferenceError: nope' }],
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.report.summary, null);
    assert.equal(result.originalBytes, null);
    assert.ok(result.report.reasons.some((r) => r.includes('timed out')));
    assert.ok(result.report.reasons.some((r) => r.includes('page errors (1)')));
    assert.ok(result.report.reasons.some((r) => r.includes('console errors (1)')));
    const origMeta = result.report.capture.original;
    assert.equal(origMeta.ok, false);
    assert.equal(origMeta.timedOut, true);
    assert.deepEqual(origMeta.pageErrors, [{ text: 'TypeError: boom', url: 'http://127.0.0.1/', lineNumber: 1, columnNumber: 2 }]);
    assert.deepEqual(origMeta.consoleMessages, [{ type: 'error', text: 'ReferenceError: nope' }]);
    assert.ok(typeof origMeta.error === 'string' && origMeta.error.includes('timed out'));
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.capture.original.timedOut, true);
    assert.equal(written.capture.original.pageErrors.length, 1);
    assert.ok(written.reasons.some((r) => r.includes('timed out')));
    assert.ok(fs.readFileSync(result.outPaths.htmlPath, 'utf8').includes('timed out'));

    // Allowlisted console noise (favicon) does not fail an otherwise healthy capture.
    const allowed = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({
        ...makeFakeCaptureResult(),
        ok: true,
        consoleMessages: [{ type: 'error', text: 'Failed to load resource: 404 favicon.ico' }],
      }),
    });
    assert.equal(allowed.exitCode, 0);
    assert.equal(allowed.report.pass, true);
    assert.equal(allowed.report.capture.original.ok, true);
  });
});

test('compare: stale AIR screenshot from a previous run is never diffed', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const paths = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir });
    fs.mkdirSync(path.dirname(paths.airOutPath), { recursive: true });
    // Pre-seed a stale air.png (checkerboard differing from the original).
    fs.writeFileSync(paths.airOutPath, encodePng(makeAirTiny()));
    let runSampleCalled = false;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      // Real captureAirSampleScreenshot; the runner refuses before writing anything.
      runSampleFn: async (opts) => {
        runSampleCalled = true;
        assert.equal(opts.screenshotPath, paths.airOutPath);
        return {
          exitCode: 1,
          screenshotPath: opts.screenshotPath,
          reportPath: paths.sampleRunnerReportPath,
          report: { pass: false, screenshot: { present: false, byteLength: 0 } },
        };
      },
    });
    assert.equal(runSampleCalled, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.equal(result.report.summary, null);
    assert.ok(result.originalBytes && result.originalBytes.byteLength > 0);
    assert.equal(result.airBytes, null);
    assert.ok(result.report.reasons.some((r) => r.includes('air sample failed')));
    assert.equal(fs.existsSync(paths.airOutPath), false);
    assert.equal(fs.existsSync(paths.diffOutPath), false);
  });
});

test('compare: failed re-run into a reused outDir clears stale original/air/diff screenshots', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const paths = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir });
    // Run 1 (offline pass) writes original.png + diff.png.
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const run1 = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
    });
    assert.equal(run1.exitCode, 0);
    assert.equal(fs.existsSync(paths.originalOutPath), true);
    assert.equal(fs.existsSync(paths.diffOutPath), true);
    // Seed a stale air.png as if an earlier capture run left one behind.
    fs.writeFileSync(paths.airOutPath, encodePng(makeAirTiny()));

    // Run 2 fails in both captures into the same outDir: no stale image
    // artifacts may remain beside the new fail-closed report.
    const run2 = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({ ...makeFakeCaptureResult(), ok: false, screenshotBytes: null, error: 'chrome missing' }),
      captureAirFn: async () => ({ ...makeFakeAirCaptureResult(), ok: false, screenshotBytes: null, error: 'air failed' }),
    });
    assert.equal(run2.exitCode, 1);
    assert.equal(run2.report.pass, false);
    assert.equal(fs.existsSync(paths.originalOutPath), false);
    assert.equal(fs.existsSync(paths.airOutPath), false);
    assert.equal(fs.existsSync(paths.diffOutPath), false);
    assert.equal(fs.existsSync(paths.reportPath), true);
    const written = JSON.parse(fs.readFileSync(paths.reportPath, 'utf8'));
    assert.equal(written.pass, false);
    assert.equal(written.summary, null);
  });
});

test('compare: colliding and case-variant output targets are refused', () => {
  assert.throws(
    () => assertComparePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/diff',
      htmlPath: path.resolve('C:/x/out/diff/report.json'),
    }),
    /colliding output/,
  );
  assert.throws(
    () => assertComparePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/diff',
      htmlPath: path.resolve('C:/x/out/diff/REPORT.json'),
    }),
    /colliding output/,
  );
  const defaultPaths = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir: 'C:/x/out/diff' });
  assert.throws(
    () => assertComparePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/diff',
      airOutPath: defaultPaths.sampleRunnerReportPath,
    }),
    /colliding output/,
  );
  // Offline / --no-air runs never invoke the sample runner, so its default
  // report path does not collide with an out-dir that happens to live there.
  const shared = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir: 'C:/x/out/air-sample-runner/brick-breaker' });
  assert.doesNotThrow(() => assertComparePathsAllowed({
    gameId: 'brick-breaker',
    outDir: 'C:/x/out/air-sample-runner/brick-breaker',
    noAir: true,
    airOutPath: shared.airOutPath,
  }));
});

test('compare: junction alias to input screenshot is refused without overwriting it', async (t) => {
  await withTempDir('air-visual-diff-alias-', async (tmpDir) => {
    const outRoot = path.join(tmpDir, 'out');
    const realDir = path.join(outRoot, 'a-real');
    fs.mkdirSync(realDir, { recursive: true });
    const inputPath = path.join(realDir, 'orig.png');
    const inputBytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(inputPath, inputBytes);
    const linkDir = path.join(outRoot, 'a-link');
    try {
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      t.skip(`symlink/junction unavailable: ${err && err.message ? err.message : String(err)}`);
      return;
    }
    const airPath = path.join(tmpDir, 'air-fixture.png');
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const aliasedTarget = path.join(linkDir, 'orig.png');
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir: path.join(outRoot, 'diff'),
        originalPath: inputPath,
        airPath,
        diffOutPath: aliasedTarget,
      }),
      /refusing to overwrite/,
    );
    // Reversed alias parameter ordering (input passed through the junction).
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir: path.join(outRoot, 'diff'),
        originalPath: path.join(linkDir, 'orig.png'),
        airPath,
        diffOutPath: inputPath,
      }),
      /refusing to overwrite/,
    );
    await assert.rejects(
      () => runVisualDiffCompare({
        gameId: 'brick-breaker',
        originalPath: inputPath,
        airPath,
        outDir: path.join(outRoot, 'diff'),
        diffOutPath: aliasedTarget,
      }),
      /refusing to overwrite/,
    );
    assert.equal(fs.readFileSync(inputPath).equals(inputBytes), true);
    // A junction into reports/ is refused by the canonical output guard too.
    const reportsDir = path.join(tmpDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const reportsLink = path.join(outRoot, 'reports-link');
    let reportsLinkCreated = false;
    try {
      fs.symlinkSync(reportsDir, reportsLink, process.platform === 'win32' ? 'junction' : 'dir');
      reportsLinkCreated = true;
    } catch (err) {
      t.diagnostic(`reports link unavailable: ${err && err.message ? err.message : String(err)}`);
    }
    if (reportsLinkCreated) {
      assert.throws(
        () => assertComparePathsAllowed({
          gameId: 'brick-breaker',
          outDir: path.join(reportsLink, 'diff'),
        }),
        /reports/,
      );
    }
  });
});

test('compare: 8.3 short-path alias to input screenshot is refused', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only 8.3 short path test');
    return;
  }
  await withTempDir('air-visual-diff-alias-', async (tmpDir) => {
    const longDir = path.join(tmpDir, 'out', 'LongDirectoryName', 'NestedDirectoryName');
    fs.mkdirSync(longDir, { recursive: true });
    const inputPath = path.join(longDir, 'OriginalScreenshotName.png');
    const inputBytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(inputPath, inputBytes);
    const shortInput = shortPathFor(inputPath);
    if (!shortInput || shortInput.toLowerCase() === path.resolve(inputPath).toLowerCase()) {
      t.skip('8.3 short names unavailable on this volume');
      return;
    }
    const airPath = path.join(tmpDir, 'air-fixture.png');
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir,
        originalPath: inputPath,
        airPath,
        reportPath: shortInput,
      }),
      /refusing to overwrite/,
    );
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir,
        originalPath: shortInput,
        airPath,
        reportPath: inputPath,
      }),
      /refusing to overwrite/,
    );
    await assert.rejects(
      () => runVisualDiffCompare({
        gameId: 'brick-breaker',
        originalPath: inputPath,
        airPath,
        outDir,
        reportPath: shortInput,
      }),
      /refusing to overwrite/,
    );
    assert.equal(fs.readFileSync(inputPath).equals(inputBytes), true);
  });
});

test('compare: case-variant and hardlink aliases of input screenshots are refused', async (t) => {
  await withTempDir('air-visual-diff-alias-', async (tmpDir) => {
    const outRoot = path.join(tmpDir, 'out');
    const fixturesDir = path.join(outRoot, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'Original.png');
    const airPath = path.join(fixturesDir, 'Air.png');
    const originalBytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(originalPath, originalBytes);
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(outRoot, 'diff');
    // Case variant of the existing input filename as a target.
    const caseTarget = path.join(fixturesDir, 'ORIGINAL.PNG');
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir,
        originalPath,
        airPath,
        diffOutPath: caseTarget,
      }),
      /refusing to overwrite/,
    );
    // Case variant on the input side.
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir,
        originalPath: path.join(fixturesDir, 'ORIGINAL.PNG'),
        airPath,
        diffOutPath: originalPath,
      }),
      /refusing to overwrite/,
    );
    // Hardlink alias: a different path that is the same file on disk.
    const hardLinkTarget = path.join(outDir, 'alias.png');
    fs.mkdirSync(outDir, { recursive: true });
    try {
      fs.linkSync(originalPath, hardLinkTarget);
    } catch (err) {
      t.diagnostic(`hardlink unavailable: ${err && err.message ? err.message : String(err)}`);
      return;
    }
    assert.throws(
      () => assertComparePathsAllowed({
        gameId: 'brick-breaker',
        outDir,
        originalPath,
        airPath,
        diffOutPath: hardLinkTarget,
      }),
      /refusing to overwrite/,
    );
    assert.equal(fs.readFileSync(originalPath).equals(originalBytes), true);
  });
});

test('compare: offline report records actual image viewport; capture report keeps requested separate', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const offlineResult = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir: path.join(tmpDir, 'out', 'offline'),
    });
    assert.deepEqual(offlineResult.report.viewport, { width: 8, height: 8, dpr: null });
    assert.equal(offlineResult.report.requestedViewport, null);

    const captureResult = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir: path.join(tmpDir, 'out', 'capture'),
      width: 1000,
      height: 900,
      dpr: 2,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(captureResult.exitCode, 0);
    assert.deepEqual(captureResult.report.viewport, { width: 8, height: 8, dpr: 2 });
    assert.deepEqual(captureResult.report.requestedViewport, { width: 1000, height: 900, dpr: 2 });
  });
});

test('compare: invalid numeric and mask options are usage refusals (exit-2 class, nothing written)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    let captureCalled = false;
    const badOptions = [
      { width: -50 },
      { height: 0 },
      { dpr: 0 },
      { tileSize: 0 },
      { topRegions: -1 },
      { tolerance: 300 },
      { timeoutMs: 0 },
      { settleMs: -1 },
      { minFrames: 0 },
      { maskRegions: ['[bad'] },
      { maskRegions: ['1,2,0,4'] },
    ];
    for (const bad of badOptions) {
      await assert.rejects(
        () => runVisualDiffCompare({
          gameId: 'brick-breaker',
          outDir,
          noAir: true,
          ...bad,
        }, {
          captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
        }),
        (err) => {
          assert.ok(err instanceof UsageConfigError, `${JSON.stringify(bad)} threw ${err && err.name}: ${err && err.message}`);
          assert.equal(err.exitCode, 2);
          return true;
        },
      );
    }
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

test('compare: steps and frozen pump controls forward to the AIR arm', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const steps = [{ type: 'wait', ms: 100 }];
    let seenAir = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
      steps,
      advanceMs: 2000,
      virtualStepMs: 16,
      stepsTimeoutMs: 9000,
      stepScreenshotSettleMs: 40,
      cdpTimeoutMs: 5151,
    }, {
      captureOriginalFn: async (opts) => {
        assert.deepEqual(opts.steps, steps);
        assert.equal(opts.advanceMs, 2000);
        return makeFakeCaptureResult();
      },
      captureAirFn: async (opts) => {
        seenAir = opts;
        return makeFakeAirCaptureResult();
      },
    });
    assert.ok(seenAir, 'AIR capture must run');
    assert.deepEqual(seenAir.steps, steps);
    assert.equal(seenAir.advanceMs, 2000);
    assert.equal(seenAir.virtualStepMs, 16);
    assert.equal(seenAir.stepsTimeoutMs, 9000);
    assert.equal(seenAir.stepScreenshotSettleMs, 40);
    assert.equal(seenAir.cdpTimeoutMs, 5151);
    assert.equal(result.exitCode, 0);

    // Without caller steps/pump controls the AIR arm stays legacy-shaped.
    let seenLegacy = null;
    await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async (opts) => { seenLegacy = opts; return makeFakeAirCaptureResult(); },
    });
    assert.ok(seenLegacy, 'AIR capture must run (legacy)');
    assert.equal('steps' in seenLegacy, false);
    assert.equal('stepsFile' in seenLegacy, false);
    assert.equal('stepsJson' in seenLegacy, false);
    assert.equal('advanceMs' in seenLegacy, false);
    assert.equal('virtualStepMs' in seenLegacy, false);
    assert.equal('stepsTimeoutMs' in seenLegacy, false);
    assert.equal('cdpTimeoutMs' in seenLegacy, false);
  });
});

test('compare: AIR runner partial diagnostics survive into the report meta', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const partial = {
      sample: { ready: false, frameCount: 1 },
      stderrTail: 'air boot tail',
      timedOut: true,
    };
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => ({
        ...makeFakeAirCaptureResult(),
        ok: false,
        exitCode: 1,
        screenshotBytes: null,
        error: 'air sample runner threw: chrome died',
        partial,
        stderrTail: 'air boot tail',
        report: null,
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    const airMeta = result.report.capture.air;
    assert.deepEqual(airMeta.partial, partial);
    assert.equal(airMeta.stderrTail, 'air boot tail');
    assert.match(airMeta.error, /chrome died/);
  });
});
