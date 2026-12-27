import test from 'node:test';
import assert from 'node:assert/strict';

import { computeVisualDiff } from '../../tools/air-visual-diff/diff.mjs';
import {
  buildVisualDiffReport,
  buildVisualDiffHtmlReport,
  stableStringify,
  VISUAL_DIFF_SCHEMA,
} from '../../tools/air-visual-diff/report.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { makeOriginalTiny, makeAirTiny, makePngBytes } from './fixtures.mjs';

function makeReportInput() {
  const original = makeOriginalTiny();
  const air = makeAirTiny();
  const diff = computeVisualDiff(original, air, { tileSize: 4 });
  return {
    original,
    air,
    originalBytes: encodePng(original),
    airBytes: encodePng(air),
    diff,
    meta: {
      gameId: 'brick-breaker',
      label: 'smoke',
      viewport: { width: 8, height: 8, dpr: 1 },
      capture: { mode: 'offline' },
    },
  };
}

test('report: schema, summary and image digests are populated', () => {
  const report = buildVisualDiffReport(makeReportInput());
  assert.equal(report.schema, VISUAL_DIFF_SCHEMA);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.pass, true);
  assert.equal(report.gameId, 'brick-breaker');
  assert.equal(report.summary.diffPixels, 1);
  assert.equal(report.summary.identical, false);
  assert.equal(report.images.original.present, true);
  assert.match(report.images.original.sha256, /^[0-9a-f]{64}$/);
  assert.equal(report.images.overlay.present, true);
  assert.equal(report.topRegions.length, 1);
  assert.equal(report.tiles.length, 4);
  assert.deepEqual(report.mask.regions, []);
});

test('report: identical images report identical=true', () => {
  const original = makeOriginalTiny();
  const diff = computeVisualDiff(original, original);
  const report = buildVisualDiffReport({
    original,
    air: original,
    originalBytes: encodePng(original),
    airBytes: encodePng(original),
    diff,
    meta: { gameId: 'brick-breaker' },
  });
  assert.equal(report.summary.identical, true);
  assert.equal(report.summary.diffPixels, 0);
  assert.deepEqual(report.topRegions, []);
});

test('report: missing pieces fail closed with explicit reasons', () => {
  const report = buildVisualDiffReport({});
  assert.equal(report.pass, false);
  assert.equal(report.summary, null);
  assert.ok(report.reasons.some((r) => r.includes('diff result missing')));
  assert.ok(report.reasons.some((r) => r.includes('original image missing')));
  assert.ok(report.reasons.some((r) => r.includes('air image missing')));
  assert.equal(report.images.original.present, false);
  assert.equal(report.images.original.sha256, null);
});

test('report: JSON stringify is byte-stable for identical inputs', () => {
  const a = stableStringify(buildVisualDiffReport(makeReportInput()));
  const b = stableStringify(buildVisualDiffReport(makeReportInput()));
  assert.equal(a, b);
  // Sorted keys: "gameId" precedes "images" precedes "schema".
  assert.ok(a.indexOf('"gameId"') < a.indexOf('"images"'));
  assert.ok(a.indexOf('"images"') < a.indexOf('"schema"'));
  // Round-trip parses back to the same summary.
  const parsed = JSON.parse(a);
  assert.equal(parsed.summary.diffPixels, 1);
});

test('report: image digests match the caller PNG bytes, not a re-encode', () => {
  const original = makeOriginalTiny();
  const diff = computeVisualDiff(original, makeAirTiny(), { tileSize: 4 });
  // Caller bytes deliberately differ from a re-encode of the decoded image
  // (solid [1,2,3] pixels instead of the tiny fixture pixels).
  const customBytes = makePngBytes(8, 8, () => [1, 2, 3, 255]);
  const report = buildVisualDiffReport({
    original,
    air: makeAirTiny(),
    originalBytes: customBytes,
    airBytes: encodePng(makeAirTiny()),
    diff,
    meta: { gameId: 'brick-breaker' },
  });
  assert.equal(report.images.original.byteLength, customBytes.byteLength);
  // A re-encode of `original` would digest differently than the caller bytes.
  const reencoded = buildVisualDiffReport({
    original,
    air: makeAirTiny(),
    originalBytes: encodePng(original),
    airBytes: encodePng(makeAirTiny()),
    diff,
    meta: { gameId: 'brick-breaker' },
  });
  assert.notEqual(report.images.original.sha256, reencoded.images.original.sha256);
});

test('report: HTML embeds base64 PNGs, summary, top regions and tile grid', () => {
  const html = buildVisualDiffHtmlReport(makeReportInput());
  assert.match(html, /^<!doctype html>/);
  assert.ok(html.includes('data:image/png;base64,'));
  assert.ok(html.includes('brick-breaker'));
  assert.ok(html.includes('diffPixels'));
  assert.ok(html.includes('Top diff regions'));
  assert.ok(html.includes('Hotspot grid'));
  assert.ok(html.includes('class="tile"'));
  // Three panels: original, AIR, overlay.
  assert.equal((html.match(/<section><h2>/g) || []).length >= 5, true);
  assert.ok(html.includes('AIR visual diff'));
});

test('report: HTML without images records unavailable panels instead of fake pixels', () => {
  const html = buildVisualDiffHtmlReport({});
  assert.ok(html.includes('unavailable'));
  assert.ok(html.includes('summary'));
  assert.ok(!html.includes('data:image/png;base64,'));
});

test('report: HTML escapes injected label text', () => {
  const input = makeReportInput();
  input.meta = { ...input.meta, gameId: '<script>x</script>' };
  const html = buildVisualDiffHtmlReport(input);
  assert.ok(!html.includes('<script>x</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('report: viewport reflects actual image size while requestedViewport keeps the capture request', () => {
  const input = makeReportInput();
  input.meta = {
    ...input.meta,
    viewport: { width: 1000, height: 900, dpr: 2 },
    requestedViewport: { width: 1000, height: 900, dpr: 2 },
  };
  const report = buildVisualDiffReport(input);
  assert.deepEqual(report.viewport, { width: 8, height: 8, dpr: 2 });
  assert.deepEqual(report.requestedViewport, { width: 1000, height: 900, dpr: 2 });
  assert.equal(buildVisualDiffReport(makeReportInput()).requestedViewport, null);
});

test('report: mask disclosure fields flow from diff.mask and summary excludes masked diffs', () => {
  const original = makeOriginalTiny();
  const air = makeAirTiny();
  const diff = computeVisualDiff(original, air, {
    tileSize: 4,
    maskRegions: [{ x: 5, y: 5, width: 1, height: 1 }],
  });
  const report = buildVisualDiffReport({
    original,
    air,
    originalBytes: encodePng(original),
    airBytes: encodePng(air),
    diff,
    meta: { gameId: 'brick-breaker', viewport: { width: 8, height: 8, dpr: 1 } },
  });
  assert.equal(report.summary.diffPixels, 0);
  assert.equal(report.summary.maxChannelDiff, 0);
  assert.equal(report.summary.inkMass, 0);
  assert.equal(report.summary.maskedPixels, 1);
  assert.equal(report.summary.maskedDiffPixels, 1);
  assert.equal(report.mask.maskedPixels, 1);
  assert.equal(report.mask.maskedDiffPixels, 1);
  assert.equal(report.mask.maskedMaxChannelDiff, 255);
  assert.equal(report.mask.maskedInkMass, 1);
  assert.equal(report.mask.regions.length, 1);
  assert.equal(report.mask.regions[0].clipped, false);
  // Masked diffs still mean the run is not identical.
  assert.equal(report.summary.identical, false);
  assert.equal(report.pass, true);
});

test('report: extraReasons fold compare-level failures into reasons/pass and HTML', () => {
  const input = makeReportInput();
  input.extraReasons = ['original capture failed: timed out'];
  const report = buildVisualDiffReport(input);
  assert.equal(report.pass, false);
  assert.equal(report.ok, false);
  assert.deepEqual(report.reasons, ['original capture failed: timed out']);
  const html = buildVisualDiffHtmlReport(input);
  assert.ok(html.includes('original capture failed: timed out'));
});
