// M727 followups after M695: parse-time numeric/alias tightening, exit-code
// cross-check teeth, HTML header n/a formatting, baseline entry validation.
// Pure Node only (no Chrome).
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCompareArgs, formatCompareHelp } from '../../tools/air-visual-diff/compare.mjs';
import { parseMatrixArgs, formatMatrixHelp, buildMatrixHtmlReport } from '../../tools/air-visual-diff/matrix.mjs';
import {
  PARITY_SCHEMA, PARITY_SCHEMA_VERSION,
  evaluateParityCell, buildParitySummary, exitCodeForParityReport,
  buildParityHtmlReport,
} from '../../tools/air-visual-diff/parity.mjs';
import { parseBaseline } from '../../tools/air-visual-diff/baseline.mjs';
import {
  parseSampleGateArgs, formatSampleGateHelp,
  exitCodeForSampleGateReport, SAMPLE_GATE_SCHEMA, SAMPLE_GATE_CHECK_IDS,
} from '../../tools/air-gate/sample-gate.mjs';
import { exitCodeForReport, BROWSER_GATE_SCHEMA, BROWSER_GATE_IDS } from '../../tools/air-gate/browser-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { makeOriginalTiny, makeAirTiny } from './fixtures.mjs';

function passingSampleReport(overrides = {}) {
  const airBytes = encodePng(makeAirTiny());
  return {
    schema: 'air-sample-runner/1', pass: true, ok: true, gameId: 'brick-breaker',
    diagnostics: {
      present: true, mode: 'canvas2d', frameCount: 5,
      runtimeErrorCount: 0, webhostErrorCount: 0,
      scripts: { executed: 1, failed: 0, skipped: 0 }, errorCount: 0, errors: [],
    },
    runtimeErrors: { count: 0, webhostErrorCount: 0, errors: [] },
    zeroDom: { pass: true, probe: null, reasons: [] },
    console: { consoleErrorCount: 0, pageErrorCount: 0, pass: true },
    screenshot: { present: true, byteLength: airBytes.byteLength },
    failedChecks: [], reasons: [], ...overrides,
  };
}

function greenParity() {
  const bytes = encodePng(makeOriginalTiny());
  const cell = {
    gameId: 'brick-breaker',
    viewport: { width: 8, height: 8, dpr: 1 },
    sampleReport: passingSampleReport({ screenshot: { present: true, byteLength: bytes.byteLength } }),
    sampleExitCode: 0,
    originalBytes: bytes,
    airBytes: bytes,
    thresholds: undefined,
  };
  return buildParitySummary([evaluateParityCell(cell)]);
}

test('M727 H1: compare/matrix numeric flags refuse non-positive/fractional/empty at parse time', () => {
  for (const fn of [parseCompareArgs, parseMatrixArgs]) {
    assert.throws(() => fn(['--tile-size', '0']), /tileSize must be a positive integer/);
    assert.throws(() => fn(['--tile-size', '1.5']), /tileSize must be a positive integer/);
    assert.throws(() => fn(['--tile-size=']), /tileSize must be a finite number/);
    assert.throws(() => fn(['--top-regions', '-1']), /topRegions must be a non-negative integer/);
    assert.throws(() => fn(['--top-regions', '1.5']), /topRegions must be a non-negative integer/);
    assert.throws(() => fn(['--tolerance=']), /threshold tolerance/);
    assert.throws(() => fn(['--max-hotspot-tiles', '1.5']), /threshold maxHotspotTiles must be a non-negative integer/);
    assert.throws(() => fn(['--max-hotspot-tiles', '-1']), /threshold maxHotspotTiles/);
    assert.throws(() => fn(['--timeout-ms', 'abc']), /timeoutMs must be a positive integer/);
    assert.throws(() => fn(['--timeout-ms', '0']), /timeoutMs must be a positive integer/);
    assert.throws(() => fn(['--settle-ms', '-1']), /settleMs must be a non-negative integer/);
    assert.throws(() => fn(['--min-frames', '0']), /minFrames must be a positive integer/);
  }
  assert.throws(() => parseCompareArgs(['--width', '800.5']), /width must be a positive integer/);
  assert.throws(() => parseCompareArgs(['--width', 'abc']), /width must be a positive integer/);
  assert.throws(() => parseCompareArgs(['--height', '0']), /height must be a positive integer/);
  // Valid values still parse.
  assert.equal(parseCompareArgs(['--tile-size', '32']).tileSize, 32);
  assert.equal(parseCompareArgs(['--top-regions', '0']).topRegions, 0);
  assert.equal(parseMatrixArgs(['--dpr', '1.5'].slice(1)).tileSize, undefined);
  assert.equal(parseMatrixArgs(['--max-hotspot-tiles', '2']).thresholds.maxHotspotTiles, 2);
  assert.equal(parseCompareArgs(['--dpr', '1.5']).dpr, 1.5);
  assert.match(formatCompareHelp(), /--tile-size/);
  assert.match(formatMatrixHelp(), /--tile-size/);
});

test('M727 H2: sample-gate parser refuses garbage numerics, >1 positional, out-dir conflicts, --out/--report together', () => {
  assert.throws(() => parseSampleGateArgs(['out/a', 'out/b']), /at most one positional/);
  assert.throws(() => parseSampleGateArgs(['--out-dir', 'out/x', 'out/a']), /positional outDir and --out-dir both given/);
  assert.throws(() => parseSampleGateArgs(['--out', 'out/a/x.json', '--report', 'out/a/y.json']), /mutually exclusive/);
  assert.throws(() => parseSampleGateArgs(['--report', 'out/a/y.json', '--out', 'out/a/x.json']), /mutually exclusive/);
  assert.throws(() => parseSampleGateArgs(['--max-diff-pixels', 'abc']), /threshold maxDiffPixels must be a finite number >= 0/);
  assert.throws(() => parseSampleGateArgs(['--tolerance', 'abc']), /threshold tolerance/);
  assert.throws(() => parseSampleGateArgs(['--tolerance', '300']), /threshold tolerance/);
  assert.throws(() => parseSampleGateArgs(['--width', 'abc']), /width must be a positive integer/);
  assert.throws(() => parseSampleGateArgs(['--tile-size', '0']), /tileSize must be a positive integer/);
  assert.throws(() => parseSampleGateArgs(['--tile-size=']), /missing value/);
  assert.throws(() => parseSampleGateArgs(['--top-regions', '-1']), /topRegions must be a non-negative integer/);
  assert.throws(() => parseSampleGateArgs(['--max-hotspot-tiles', '1.5']), /threshold maxHotspotTiles must be a non-negative integer/);
  assert.throws(() => parseSampleGateArgs(['--timeout-ms', 'abc']), /timeoutMs must be a positive integer/);
  // Single alias still works.
  assert.deepEqual(parseSampleGateArgs(['out/custom']).positional, ['out/custom']);
  assert.equal(parseSampleGateArgs(['--out', 'out/a/y.json']).reportPath, 'out/a/y.json');
  assert.deepEqual(parseSampleGateArgs(['--max-diff-pixels', '3']).thresholds, { maxDiffPixels: 3 });
  assert.match(formatSampleGateHelp(), /mutually exclusive/);
  assert.match(formatSampleGateHelp(), /Positional alias/);
});

test('M727 H3: exitCodeForParityReport refuses forged greens beyond M695 teeth', () => {
  const good = greenParity();
  assert.equal(good.pass, true);
  assert.equal(exitCodeForParityReport(good), 0);
  const mutations = [
    (s) => { s.thresholds = []; },
    (s) => { delete s.thresholdsUniform; },
    (s) => { s.thresholds = {}; },
    (s) => { s.thresholds.maxDiffPixels = null; },
    (s) => { s.thresholds.tolerance = 300; },
    (s) => { s.thresholds.maxHotspotTiles = 1.5; },
    (s) => { s.reasons = 'boom'; },
    (s) => { s.cells[0].reasons = 'boom'; },
    (s) => { delete s.cells[0].visual; },
    (s) => { s.cells[0].visual = null; },
    (s) => { s.cells[0].sample.checks.visual.reasons = ['x']; },
    (s) => { s.cells[0].ok = false; },
    (s) => { s.schemaVersion = 99; },
    (s) => { delete s.schemaVersion; },
  ];
  for (const mutate of mutations) {
    const forged = structuredClone(good);
    mutate(forged);
    assert.equal(exitCodeForParityReport(forged), 1);
  }
});

test('M727 H4: exitCodeForSampleGateReport refuses forged greens (schema/reasons/thresholds/extra checks)', () => {
  const checks = {};
  for (const id of SAMPLE_GATE_CHECK_IDS) checks[id] = { id, pass: true, reasons: [] };
  const good = {
    schema: SAMPLE_GATE_SCHEMA, pass: true, ok: true, checks, failedChecks: [], reasons: [],
    thresholds: { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0 },
  };
  assert.equal(exitCodeForSampleGateReport(good), 0);
  const mutations = [
    (s) => { s.schema = 'bogus/9'; },
    (s) => { s.reasons = ['x']; },
    (s) => { delete s.thresholds; },
    (s) => { s.thresholds.maxHotspotTiles = 1.5; },
    (s) => { s.thresholds.tolerance = 300; },
    (s) => { s.thresholds.maxDiffPixels = null; },
    (s) => { s.checks.zzz = { id: 'zzz', pass: false, reasons: ['x'] }; },
  ];
  for (const mutate of mutations) {
    const forged = structuredClone(good);
    mutate(forged);
    assert.equal(exitCodeForSampleGateReport(forged), 1);
  }
});

test('M727 H5: exitCodeForReport requires canonical browser-gate ids, schema, no duplicates/extras', () => {
  const full = { schema: BROWSER_GATE_SCHEMA, ok: true, gates: BROWSER_GATE_IDS.map((id) => ({ id, pass: true, status: 'evaluated', reasons: [] })) };
  assert.equal(exitCodeForReport(full), 0);
  assert.equal(exitCodeForReport({ ok: true, gates: [{ id: 'a', pass: true }] }), 1);
  assert.equal(exitCodeForReport({ schema: BROWSER_GATE_SCHEMA, ok: true, gates: [{ id: 'probe', pass: true }] }), 1);
  const dup = structuredClone(full);
  dup.gates.push({ id: 'probe', pass: true, status: 'evaluated', reasons: [] });
  assert.equal(exitCodeForReport(dup), 1);
  const extra = structuredClone(full);
  extra.gates.push({ id: 'bogus', pass: true, status: 'evaluated', reasons: [] });
  assert.equal(exitCodeForReport(extra), 1);
  const missing = structuredClone(full);
  missing.gates = missing.gates.filter((g) => g.id !== 'pixel');
  assert.equal(exitCodeForReport(missing), 1);
  assert.equal(exitCodeForReport({ schema: 'bogus/9', ok: true, gates: full.gates }), 1);
});

test('M727 H6: matrix/parity HTML headers render n/a for junk counts (never undefined/NaN)', () => {
  const forgedMatrix = {
    schema: 'air-visual-diff-matrix/1', pass: true, ok: true,
    cellCount: 1, passedCells: 1, failedCells: 0,
    identicalCells: undefined, totalDiffPixels: NaN, totalHotspotTiles: undefined, worstCell: undefined,
    cells: [{ gameId: 'g', label: 'l', status: 'pass', pass: true, identical: true, diffPixels: 0, diffRatio: 0, inkMass: 0, hotspotTiles: 0, viewport: { width: 1, height: 1, dpr: 1 } }],
    aggregatedTopRegions: [], reasons: [],
  };
  const mhtml = buildMatrixHtmlReport(forgedMatrix);
  assert.ok(!mhtml.includes('undefined'), 'matrix HTML must not leak undefined');
  assert.ok(!mhtml.includes('NaN'), 'matrix HTML must not leak NaN');
  assert.ok(mhtml.includes('totalDiffPixels n/a'));
  const forgedParity = {
    schema: PARITY_SCHEMA, schemaVersion: PARITY_SCHEMA_VERSION, pass: true,
    cellCount: NaN, passedCells: undefined, failedCells: NaN, worstCell: undefined,
    thresholds: { maxDiffPixels: NaN, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0, maxHotspotTiles: 0, tolerance: 0 },
    thresholdsUniform: false, failedChecks: [],
    cells: [{ gameId: 'g', label: 'l', pass: true, visualPass: true, samplePass: true, visual: { diffPixels: NaN, diffRatio: undefined, inkMass: NaN, maxChannelDiff: undefined, hotspotTiles: NaN, tolerance: undefined, thresholdPass: null }, sample: { failedChecks: [] } }],
    reasons: [],
  };
  const phtml = buildParityHtmlReport(forgedParity);
  assert.ok(!phtml.includes('undefined'), 'parity HTML must not leak undefined');
  assert.ok(!phtml.includes('NaN'), 'parity HTML must not leak NaN');
  assert.ok(phtml.includes('cells n/a'));
});

test('M727 H7: parseBaseline refuses non-finite/string numeric stats in entries', () => {
  assert.throws(
    () => parseBaseline('{"entries":{"brick-breaker|8x8@1":{"diffPixels":"9"}}}'),
    /diffPixels must be a non-negative integer/,
  );
  assert.throws(
    () => parseBaseline('{"entries":{"brick-breaker|8x8@1":{"diffRatio":"0.5"}}}'),
    /diffRatio must be a finite number/,
  );
  assert.throws(
    () => parseBaseline('{"entries":{"brick-breaker|8x8@1":{"hotspotTiles":1.5}}}'),
    /hotspotTiles must be a non-negative integer/,
  );
  assert.throws(
    () => parseBaseline('{"entries":{"brick-breaker|8x8@1":{"inkMass":-1}}}'),
    /inkMass must be a finite number/,
  );
  // Valid numeric/null stats still parse.
  const ok = parseBaseline('{"entries":{"brick-breaker|8x8@1":{"diffPixels":9,"diffRatio":0.5,"inkMass":null,"maxChannelDiff":0,"hotspotTiles":2}}}');
  assert.equal(ok.entries['brick-breaker|8x8@1'].diffPixels, 9);
  const empty = parseBaseline('{"entries":{}}');
  assert.deepEqual(empty.entries, {});
});
