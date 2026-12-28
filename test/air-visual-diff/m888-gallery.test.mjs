import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildTriptychImage,
  buildAmplifiedDiffImage,
  buildHotspotContactSheetImage,
  computeVisualDiff,
  encodeImagePng,
  TRIPTYCH_GUTTER,
  HOTSPOT_SHEET_GUTTER,
  HOTSPOT_SHEET_CELL_WIDTH,
  HOTSPOT_SHEET_CELL_HEIGHT,
  HOTSPOT_SHEET_LABEL_HEIGHT,
  DEFAULT_DIFF_AMPLIFY,
  DEFAULT_HOTSPOT_SHEET_TILES,
} from '../../tools/air-visual-diff/diff.mjs';
import {
  buildVisualDiffReport,
  buildVisualDiffHtmlReport,
  buildVisualDiffMarkdownReport,
} from '../../tools/air-visual-diff/report.mjs';
import {
  parseCompareArgs,
  runVisualDiffCompare,
  resolveCompareOutputPaths,
  assertComparePathsAllowed,
} from '../../tools/air-visual-diff/compare.mjs';
import {
  parseMatrixArgs,
  runVisualDiffMatrix,
} from '../../tools/air-visual-diff/matrix.mjs';
import { encodePng, decodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  makeImage,
  makeOriginalTiny,
  makeAirTiny,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
} from './fixtures.mjs';

const COMPARE_SCRIPT = fileURLToPath(new URL('../../tools/air-visual-diff/compare.mjs', import.meta.url));

function pixelAt(image, x, y) {
  const at = (y * image.width + x) * 4;
  return [image.data[at], image.data[at + 1], image.data[at + 2], image.data[at + 3]];
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('m888/diff: amplified diff clamps x4 and blacks out within-tolerance pixels', () => {
  const original = makeImage(2, 1, () => [100, 100, 100, 255]);
  const air = makeImage(2, 1, (x) => (x === 0 ? [110, 100, 100, 255] : [255, 255, 255, 255]));
  const amplified = buildAmplifiedDiffImage(original, air, { tolerance: 0, amplify: 4 });
  assert.deepEqual(pixelAt(amplified, 0, 0), [40, 0, 0, 255]);
  assert.deepEqual(pixelAt(amplified, 1, 0), [255, 255, 255, 255]); // clamped at 255
  const tolerated = buildAmplifiedDiffImage(original, air, { tolerance: 10, amplify: 4 });
  assert.deepEqual(pixelAt(tolerated, 0, 0), [0, 0, 0, 255]);
  assert.deepEqual(pixelAt(tolerated, 1, 0), [255, 255, 255, 255]);
  assert.throws(() => buildAmplifiedDiffImage(original, makeImage(1, 1, () => [0, 0, 0, 255])), /size mismatch/);
});

test('m888/diff: triptych is original | AIR | amplified diff with gray gutters, deterministic', () => {
  const triptych = buildTriptychImage(makeOriginalTiny(), makeAirTiny(), { tolerance: 0, amplify: 4 });
  assert.equal(triptych.width, 8 * 3 + TRIPTYCH_GUTTER * 2);
  assert.equal(triptych.height, 8);
  // Panel 1 (original): white block pixel (1,1) survives verbatim.
  assert.deepEqual(pixelAt(triptych, 1, 1), [255, 255, 255, 255]);
  // Gutter between panel 1 and 2 is solid #33404f.
  assert.deepEqual(pixelAt(triptych, 8, 0), [51, 64, 79, 255]);
  // Panel 2 (AIR): the only differing pixel (5,5) sits at x=width+gutter+5.
  const airX = 8 + TRIPTYCH_GUTTER + 5;
  assert.deepEqual(pixelAt(triptych, airX, 5), [255, 255, 255, 255]);
  // Panel 3 (amplified diff): (5,5) delta 255 x4 clamps to white; elsewhere black.
  const diffX = 2 * (8 + TRIPTYCH_GUTTER) + 5;
  assert.deepEqual(pixelAt(triptych, diffX, 5), [255, 255, 255, 255]);
  assert.deepEqual(pixelAt(triptych, diffX - 5, 0), [0, 0, 0, 255]);
  // Identical inputs -> byte-identical PNG.
  const again = buildTriptychImage(makeOriginalTiny(), makeAirTiny(), { tolerance: 0, amplify: 4 });
  assert.deepEqual(encodeImagePng(triptych), encodeImagePng(again));
  // Default amplify is x4.
  assert.equal(DEFAULT_DIFF_AMPLIFY, 4);
  assert.deepEqual(
    pixelAt(buildTriptychImage(makeOriginalTiny(), makeAirTiny()), diffX, 5),
    pixelAt(triptych, diffX, 5),
  );
});

test('m888/diff: hotspot contact sheet lays out ranked crops with labels, null when no tiles', () => {
  const original = makeOriginalTiny();
  const air = makeAirTiny();
  const diff = computeVisualDiff(original, air, { tileSize: 4 });
  const sheet = buildHotspotContactSheetImage(original, air, { diff });
  assert.ok(sheet, 'sheet built');
  assert.equal(sheet.tiles.length, 1);
  assert.equal(sheet.tiles[0].index, 3);
  // One tile, 4 columns -> width = 4*cell + 5*gutter; height = 1*cell + 2*gutter.
  assert.equal(sheet.width, 4 * HOTSPOT_SHEET_CELL_WIDTH + 5 * HOTSPOT_SHEET_GUTTER);
  assert.equal(sheet.height, HOTSPOT_SHEET_CELL_HEIGHT + 2 * HOTSPOT_SHEET_GUTTER);
  // Crop area painted (not gutter gray) at the cell origin.
  assert.notDeepEqual(pixelAt(sheet, HOTSPOT_SHEET_GUTTER, HOTSPOT_SHEET_GUTTER), [51, 64, 79, 255]);
  // Label bar is dark (#1d2733) with light rank-glyph pixels somewhere in it.
  const labelY = HOTSPOT_SHEET_GUTTER + (HOTSPOT_SHEET_CELL_HEIGHT - HOTSPOT_SHEET_LABEL_HEIGHT);
  assert.deepEqual(pixelAt(sheet, HOTSPOT_SHEET_GUTTER + HOTSPOT_SHEET_CELL_WIDTH - 1, labelY), [29, 39, 51, 255]);
  let glyphPixels = 0;
  for (let y = labelY; y < labelY + HOTSPOT_SHEET_LABEL_HEIGHT; y += 1) {
    for (let x = HOTSPOT_SHEET_GUTTER; x < HOTSPOT_SHEET_GUTTER + HOTSPOT_SHEET_CELL_WIDTH; x += 1) {
      const p = pixelAt(sheet, x, y);
      if (p[0] === 230 && p[1] === 237 && p[2] === 243) glyphPixels += 1;
    }
  }
  assert.ok(glyphPixels > 0, 'rank label glyphs drawn');
  // Determinism.
  const again = buildHotspotContactSheetImage(original, air, { diff });
  assert.deepEqual(encodeImagePng(sheet), encodeImagePng(again));
  // No diffs -> null sheet (no file should be written downstream).
  const identical = computeVisualDiff(original, original, { tileSize: 4 });
  assert.equal(buildHotspotContactSheetImage(original, original, { diff: identical }), null);
  // A zero limit disables the sheet even with hotspots.
  assert.equal(buildHotspotContactSheetImage(original, air, { diff, limit: 0 }), null);
  assert.equal(DEFAULT_HOTSPOT_SHEET_TILES, 8);
});

test('m888/report: images.triptych/hotspotSheet digests and artifacts paths are additive', () => {
  const original = makeOriginalTiny();
  const air = makeAirTiny();
  const diff = computeVisualDiff(original, air, { tileSize: 4 });
  const report = buildVisualDiffReport({
    original,
    air,
    originalBytes: encodePng(original),
    airBytes: encodePng(air),
    diff,
    meta: { gameId: 'brick-breaker', viewport: { width: 8, height: 8, dpr: 1 } },
  });
  // Backward-compatible: pre-existing fields unchanged in meaning.
  assert.equal(report.schema, 'air-visual-diff/1');
  assert.equal(report.summary.diffPixels, 1);
  assert.equal(report.images.overlay.present, true);
  // Additive triptych + hotspot sheet summaries match a fresh encode.
  const expectedTriptych = encodeImagePng(buildTriptychImage(original, air, { tolerance: 0, amplify: 4 }));
  assert.equal(report.images.triptych.present, true);
  assert.equal(report.images.triptych.byteLength, expectedTriptych.byteLength);
  const expectedSheet = encodeImagePng(buildHotspotContactSheetImage(original, air, { diff }));
  assert.equal(report.images.hotspotSheet.present, true);
  assert.equal(report.images.hotspotSheet.byteLength, expectedSheet.byteLength);
  assert.match(report.images.triptych.sha256, /^[0-9a-f]{64}$/);
  assert.match(report.images.hotspotSheet.sha256, /^[0-9a-f]{64}$/);
  // Relative artifact paths only (no absolute host paths).
  assert.equal(report.artifacts.triptych, 'triptych.png');
  assert.equal(report.artifacts.hotspotSheet, 'hotspots.png');
  assert.equal(report.artifacts.triptych.includes(':'), false);
  assert.equal(report.gallery.triptychAmplify, 4);
  assert.equal(report.gallery.hotspotSheetTiles, 1);
  // Identical images: triptych still present (black diff panel), sheet absent.
  const sameReport = buildVisualDiffReport({
    original,
    air: original,
    diff: computeVisualDiff(original, original, { tileSize: 4 }),
    meta: { gameId: 'brick-breaker' },
  });
  assert.equal(sameReport.images.triptych.present, true);
  assert.equal(sameReport.images.hotspotSheet.present, false);
  assert.equal(sameReport.artifacts.hotspotSheet, null);
  assert.equal(sameReport.gallery.hotspotSheetTiles, 0);
  // Missing images: gallery stays absent and the report still fails closed.
  const empty = buildVisualDiffReport({});
  assert.equal(empty.images.triptych.present, false);
  assert.equal(empty.images.hotspotSheet.present, false);
  assert.equal(empty.artifacts.triptych, null);
  assert.equal(empty.pass, false);
  // HTML embeds both galleries; markdown lists their digests/paths.
  const html = buildVisualDiffHtmlReport({
    original,
    air,
    originalBytes: encodePng(original),
    airBytes: encodePng(air),
    diff,
    meta: { gameId: 'brick-breaker' },
  });
  assert.ok(html.includes('Triptych'));
  assert.ok(html.includes('Hotspot crops'));
  const markdown = buildVisualDiffMarkdownReport({
    original,
    air,
    originalBytes: encodePng(original),
    airBytes: encodePng(air),
    diff,
    meta: { gameId: 'brick-breaker' },
  });
  assert.ok(markdown.includes('triptych sha256'));
  assert.ok(markdown.includes('hotspotSheet sha256'));
});

test('m888/compare: offline run writes triptych.png/hotspots.png and records artifact paths', async () => {
  await withTempDir('air-visual-diff-m888-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');

    // Defaults in the resolver + guard.
    const paths = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir });
    assert.equal(path.basename(paths.triptychOutPath), 'triptych.png');
    assert.equal(path.basename(paths.hotspotSheetOutPath), 'hotspots.png');
    assert.throws(
      () => assertComparePathsAllowed({ gameId: 'brick-breaker', outDir, triptychOutPath: paths.diffOutPath }),
      /colliding output/,
    );
    const inOutInput = path.join(tmpDir, 'out', 'input-original.png');
    assert.throws(
      () => assertComparePathsAllowed({ gameId: 'brick-breaker', outDir, hotspotSheetOutPath: inOutInput, originalPath: inOutInput, airPath }),
      /refusing to overwrite/,
    );

    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
      tileSize: 4,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(fs.existsSync(result.outPaths.triptychOutPath), true);
    assert.equal(fs.existsSync(result.outPaths.hotspotSheetOutPath), true);
    assert.ok(result.triptychBytes && result.triptychBytes.byteLength > 0);
    assert.ok(result.hotspotSheetBytes && result.hotspotSheetBytes.byteLength > 0);
    assert.equal(result.hotspotSheetTileCount, 1);
    assert.equal(result.report.artifacts.triptych, 'triptych.png');
    assert.equal(result.report.artifacts.hotspotSheet, 'hotspots.png');
    assert.equal(result.report.images.triptych.present, true);
    assert.equal(result.report.images.hotspotSheet.present, true);
    // Written files decode as PNGs of the expected gallery sizes.
    const triptychImage = decodePng(fs.readFileSync(result.outPaths.triptychOutPath));
    assert.equal(triptychImage.width, 8 * 3 + TRIPTYCH_GUTTER * 2);
    const sheetImage = decodePng(fs.readFileSync(result.outPaths.hotspotSheetOutPath));
    assert.equal(sheetImage.width, 4 * HOTSPOT_SHEET_CELL_WIDTH + 5 * HOTSPOT_SHEET_GUTTER);
    // Byte determinism across a second run into the same dir.
    const firstTriptych = fs.readFileSync(result.outPaths.triptychOutPath);
    const second = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
      tileSize: 4,
    });
    assert.equal(second.exitCode, 0);
    assert.equal(fs.readFileSync(result.outPaths.triptychOutPath).equals(firstTriptych), true);
    // A failed re-run clears stale gallery files beside the new report.
    const failed = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({ ...makeFakeCaptureResult(), ok: false, screenshotBytes: null, error: 'chrome missing' }),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(failed.exitCode, 1);
    assert.equal(fs.existsSync(result.outPaths.triptychOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.hotspotSheetOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
  });
});

test('m888/compare: identical images write triptych but no hotspot sheet; parse handles new flags', async () => {
  const opts = parseCompareArgs(['--diff-amplify', '2', '--hotspot-sheet-tiles', '3', '--triptych-out', 'out/x/t.png']);
  assert.equal(opts.diffAmplify, 2);
  assert.equal(opts.hotspotSheetTiles, 3);
  assert.equal(opts.triptychOutPath, 'out/x/t.png');
  assert.throws(() => parseCompareArgs(['--diff-amplify', '0']), /must be a finite number/);
  assert.throws(() => parseCompareArgs(['--hotspot-sheet-tiles', '-1']), /non-negative integer/);

  // M997: this case used to run --no-air (self-diff: identical=true +
  // triptych from the original vs itself). --no-air is now original-only
  // with null parity and no triptych, so the identical-images gallery
  // assertion runs OFFLINE with two identical PNG files instead.
  await withTempDir('air-visual-diff-m888-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeOriginalTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      originalPath,
      airPath,
      ignoreBrowserLocks: true,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.summary.identical, true);
    assert.equal(fs.existsSync(result.outPaths.triptychOutPath), true);
    assert.equal(fs.existsSync(result.outPaths.hotspotSheetOutPath), false);
    assert.equal(result.report.images.hotspotSheet.present, false);
    assert.equal(result.report.artifacts.hotspotSheet, null);
    assert.equal(result.hotspotSheetBytes, null);
  });

  // M997 original-only: --no-air writes no triptych (self-diff trap removed).
  await withTempDir('air-visual-diff-m888-', async (tmpDir) => {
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
    assert.equal(result.report.mode, 'original-only');
    assert.equal(result.report.summary, null);
    assert.equal(fs.existsSync(result.outPaths.triptychOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.hotspotSheetOutPath), false);
    assert.equal(result.report.images.hotspotSheet.present, false);
    assert.equal(result.report.artifacts.hotspotSheet, null);
    assert.equal(result.hotspotSheetBytes, null);
  });
});

test('m888/matrix: per-cell triptych/hotspot files are written; new flags forward to cells', async () => {
  const opts = parseMatrixArgs(['--diff-amplify=2', '--hotspot-sheet-tiles', '2']);
  assert.equal(opts.diffAmplify, 2);
  assert.equal(opts.hotspotSheetTiles, 2);

  await withTempDir('air-visual-diff-m888-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'matrix');
    const result = await runVisualDiffMatrix({
      games: ['brick-breaker'],
      viewports: ['1000x900@1'],
      pairs: { 'brick-breaker|1000x900@1': { original: originalPath, air: airPath } },
      outDir,
      tileSize: 4,
      diffAmplify: 2,
      hotspotSheetTiles: 2,
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.summary.reasons));
    const cellDir = path.join(outDir, 'brick-breaker', '1000x900@1');
    assert.equal(fs.existsSync(path.join(cellDir, 'triptych.png')), true);
    assert.equal(fs.existsSync(path.join(cellDir, 'hotspots.png')), true);
    const cellReport = JSON.parse(fs.readFileSync(path.join(cellDir, 'report.json'), 'utf8'));
    assert.equal(cellReport.artifacts.triptych, 'triptych.png');
    assert.equal(cellReport.artifacts.hotspotSheet, 'hotspots.png');
    assert.equal(cellReport.gallery.triptychAmplify, 2);
    assert.equal(cellReport.gallery.hotspotSheetTiles, 1);
  });
});

test('m888/cli: offline compare exits 0 and stdout carries both gallery paths', async () => {
  await withTempDir('air-visual-diff-m888-cli-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'cli');
    const res = spawnSync(process.execPath, [COMPARE_SCRIPT, '--original', originalPath, '--air', airPath, '--out-dir', outDir, '--tile-size', '4'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr || '');
    const summary = JSON.parse(res.stdout);
    assert.ok(summary.triptychPath && summary.triptychPath.endsWith('triptych.png'), summary.triptychPath);
    assert.ok(summary.hotspotSheetPath && summary.hotspotSheetPath.endsWith('hotspots.png'), summary.hotspotSheetPath);
    assert.equal(fs.existsSync(path.join(outDir, 'triptych.png')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'hotspots.png')), true);
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(report.artifacts.triptych, 'triptych.png');
    assert.equal(report.artifacts.hotspotSheet, 'hotspots.png');
  });
});
