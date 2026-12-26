// M374 official golden vsChrome metrics bridge — pure-Node teeth tests.
//
// No Chrome, no pngjs, no pixelmatch package: synthetic RGBA fixtures + a local
// pixelmatch-shaped stub (the bridge delegates pixelmatch semantics to the
// injected function; official runs pass pixelmatch@5.3.0). Covers:
//   - module purity (no node:* import / disk / browser / network) + frozen
//     official thresholds + exact M264 computeVsChromeMetrics formula wiring
//   - identical images -> zero paint/blob/ink/inkMass, measured counts, pass
//   - pixel deltas outside textRects -> paint/blob respond; 4x4 boundary passes,
//     6x6 fails; in-textRect differences stay masked for paint/blob
//   - glyph shift -> ink fails with paint/blob/inkMass clean; dimmer glyph ->
//     inkMass fails with paint/blob/ink clean
//   - malformed evidence / missing images / hostile getters / bad rects /
//     counts drift / bad pixelmatch / decoder failures all fail closed
//   - injected PNG decodePng path == RGBA path; raw bytes without decoder reject
//   - textMismatches: match/mismatch/missing/extra/map/malformed/omitted
//   - deep freeze + copy isolation + input immutability + repeated calls
//   - batch per-DPR aggregation (worst across scenes, DPR1+2 required, duplicates,
//     unknown DPR, mixed text presence, unmeasured inkMass fail closed)
//   - end-to-end with M335 buildOfficialGoldenVsChromeArm +
//     M255 normalizeVisualEvidence (official-golden arm accepted, over-gate
//     verbatim, textMismatches rejected, dom-mirror manifest rejected)
//   - direct helper argument validation (normalizeOfficialGoldenImage,
//     aggregateOfficialGoldenSceneMetrics, buildOfficialGoldenVsChromeArmFromResults)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGoldenEvidenceForAdapter,
  buildOfficialGoldenVsChromeArm,
} from '../../tools/m1/official-golden-capture.mjs';
import {
  OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION,
  OFFICIAL_GOLDEN_METRICS_DPRS,
  OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS,
  OFFICIAL_GOLDEN_METRICS,
  normalizeOfficialGoldenImage,
  compareOfficialGoldenTextContents,
  computeOfficialGoldenSceneVsChromeMetrics,
  aggregateOfficialGoldenSceneMetrics,
  computeOfficialGoldenVsChromeMetrics,
  buildOfficialGoldenVsChromeArmFromResults,
} from '../../tools/m1/official-golden-metrics.mjs';
import {
  computePaintBlob,
  computeInkShift,
  computeInkMass,
  GOLDEN_THRESHOLDS,
} from '../../tools/golden-compare/compare-metrics.mjs';
import { normalizeVisualEvidence } from '../../tools/m1/visual-evidence-adapter.mjs';
import { M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import {
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeVisualEvidenceInput,
} from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SRC_PATH = path.join(AUDIT_ROOT, 'tools', 'm1', 'official-golden-metrics.mjs');

// Small synthetic viewport keeps pixel loops fast; the bridge is viewport-agnostic
// (real corpus runs at 390x844 -> DPR1 390x844 / DPR2 780x1688).
const VW = 80;
const VH = 60;
const BG = [13, 21, 38];
const WHITE = [240, 240, 240];
const GRAY = [120, 120, 120];

function jsonClone(v) {
  return JSON.parse(JSON.stringify(v));
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function makeImage(width, height, draw) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const [r, g, b] = draw(x, y);
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

// Local pixelmatch-shaped stub: counts pixels whose max RGB channel delta/255
// exceeds opts.threshold and writes a diff mask. Deterministic and dependency-free.
function pixelmatchStub(a, b, diff, width, height, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.1;
  let changed = 0;
  for (let i = 0; i < width * height; i += 1) {
    const at = i * 4;
    const delta = Math.max(
      Math.abs(a[at] - b[at]),
      Math.abs(a[at + 1] - b[at + 1]),
      Math.abs(a[at + 2] - b[at + 2]),
    ) / 255;
    if (delta > threshold) {
      changed += 1;
      if (diff) {
        diff[at] = 255;
        diff[at + 1] = 0;
        diff[at + 2] = 0;
        diff[at + 3] = 255;
      }
    }
  }
  return changed;
}

function textOfScene(scene) {
  return scene === 'battle' ? '1:45' : '卡组';
}

function makeEvidence(scene, dpr, metadataOverrides = {}) {
  const metadata = {
    scene,
    dpr,
    viewport: { width: VW, height: VH },
    textBoxes: [{
      id: `${scene}:text:0`,
      text: textOfScene(scene),
      visibleTextRect: [10, 10, 30, 12],
      fontSizeCss: 12,
      baselineCss: 21,
    }],
    ...metadataOverrides,
  };
  return buildGoldenEvidenceForAdapter(metadata);
}

function lowMassEvidence(scene, dpr) {
  // 2x2 CSS text rect at 1px font -> band mass well under the official
  // `want > 2000` low-mass skip, so evaluatedInkMassBands is honestly 0.
  const metadata = {
    scene,
    dpr,
    viewport: { width: VW, height: VH },
    textBoxes: [{
      id: `${scene}:text:0`,
      text: '1',
      visibleTextRect: [10, 10, 2, 2],
      fontSizeCss: 1,
      baselineCss: 12,
    }],
  };
  return buildGoldenEvidenceForAdapter(metadata);
}

// Golden glyph block: CSS [12,11,26,10] scaled by dpr, inside visibleTextRect
// [10,10,30,12] (DPR1 mask pad=1 covers x9..41, y9..23; DPR2 x19..81, y19..45).
function goldenDraw(dpr) {
  const x0 = 12 * dpr;
  const x1 = 38 * dpr;
  const y0 = 11 * dpr;
  const y1 = 21 * dpr;
  return (x, y) => (x >= x0 && x < x1 && y >= y0 && y < y1 ? WHITE : BG);
}

function goldenImage(dpr) {
  return makeImage(VW * dpr, VH * dpr, goldenDraw(dpr));
}

function shiftedDraw(dx, dy) {
  return (x, y) => (x >= 12 + dx && x < 38 + dx && y >= 11 + dy && y < 21 + dy ? WHITE : BG);
}

function colorDraw(rgb) {
  return (x, y) => (x >= 12 && x < 38 && y >= 11 && y < 21 ? rgb : BG);
}

function spotDraw(x0, y0, size) {
  return (x, y) => {
    if (x >= x0 && x < x0 + size && y >= y0 && y < y0 + size) return WHITE;
    return goldenDraw(1)(x, y);
  };
}

function whitePixelAt(px, py) {
  return (x, y) => {
    if (x === px && y === py) return WHITE;
    return goldenDraw(1)(x, y);
  };
}

function makeSceneOptions(overrides = {}) {
  const evidence = overrides.evidence || makeEvidence('battle', 1);
  const golden = overrides.goldenImage || goldenImage(1);
  const candidate = overrides.candidateImage || goldenImage(1);
  return {
    evidence,
    goldenImage: golden,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
    candidateTextContents: [{ id: 'battle:text:0', text: '1:45' }],
    ...overrides,
  };
}

function makeBatchEntries() {
  const entries = [];
  for (const scene of ['battle', 'deck']) {
    for (const dpr of [1, 2]) {
      entries.push({
        evidence: makeEvidence(scene, dpr),
        goldenImage: goldenImage(dpr),
        candidateImage: goldenImage(dpr),
        candidateTextContents: [{ id: `${scene}:text:0`, text: textOfScene(scene) }],
      });
    }
  }
  return entries;
}

function assertDeepFrozen(value, label = 'result') {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value), `${label} must be frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`);
}

function makeFormalManifest(overrides = {}) {
  return {
    goldenKind: 'official-golden',
    goldenProvenance: 'official-chrome',
    goldenSource: 'm374 synthetic official golden test source',
    corpusHash: 'a'.repeat(64),
    ...overrides,
  };
}

// --------------------------------------------------------------- 1. source teeth

test('m374: module purity (no node:*/fs/browser/network), LF only, frozen official thresholds, exact M264 formula wiring', () => {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  assert.ok(!source.includes('\r'), 'official-golden-metrics.mjs must be LF-only');
  assert.ok(!/\bfrom\s+['"](?:node:|[^'"]*(?:pngjs|pixelmatch|playwright|puppeteer))/.test(source),
    'must not statically import node:* / pngjs / pixelmatch / browser drivers');
  assert.ok(!/\brequire\s*\(/.test(source), 'must not use require');
  assert.ok(!/\bwriteFileSync|\bappendFileSync|\bmkdirSync|\bcreateWriteStream|\bexecFileSync|\bspawnSync|\bfetch\(/.test(source),
    'must not write disk / spawn processes / hit network');
  assert.ok(!/\banalyze\b|\bchrome\.lock\b/.test(source), 'must not touch chrome.lock');
  assert.ok(!/\bresolveThresholds\b/.test(source), 'no threshold override path: never resolve/loosen thresholds');
  assert.ok(!/text:\s*false/.test(source), 'text checks must stay enabled (text: true)');

  // Formula wiring identical to M264 computeVsChromeMetrics
  // (tools/m1/visual-evidence-capture.mjs:792-807).
  assert.match(source, /computePaintBlob\(candidate, golden, \{\s*pixelmatch,\s*golden: \{ nodes: evidence\.textNodes \},\s*\}\)/);
  assert.match(source, /computeInkShift\(\{ nodes: evidence\.textNodes \}, candidate, \{\s*referencePng: golden,\s*text: true,\s*\}\)/);
  assert.match(source, /computeInkMass\(evidence\.goldenNodes, candidate, golden, \{ text: true \}\)/);
  assert.match(source, /buildOfficialGoldenVsChromeArm\(\{ manifest, environment, perDprMetrics \}\)/);
  assert.match(source, /return deepFreeze\(/);
  assert.match(source, /textRectsCount: evidence\.totalRects/);

  // Frozen official thresholds, identical to GOLDEN_THRESHOLDS and M1_EXACT hard gate.
  assert.equal(OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION, 'audit-m1-official-golden-metrics/1');
  assert.deepEqual(OFFICIAL_GOLDEN_METRICS_DPRS, [1, 2]);
  assert.ok(Object.isFrozen(OFFICIAL_GOLDEN_METRICS_DPRS));
  assert.deepEqual(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS, {
    paintMax: 0.005,
    blobMax: 16,
    inkMax: 0.5,
    inkMassMax: 0.15,
  });
  assert.ok(Object.isFrozen(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS));
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.paintMax, GOLDEN_THRESHOLDS.paintMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.blobMax, GOLDEN_THRESHOLDS.blobMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMax, GOLDEN_THRESHOLDS.inkMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax, GOLDEN_THRESHOLDS.inkMassMax);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.paintMax, M1_THRESHOLDS.vsChrome.paint);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.blobMax, M1_THRESHOLDS.vsChrome.blob);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMax, M1_THRESHOLDS.vsChrome.ink);
  assert.equal(OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax, M1_THRESHOLDS.vsChrome.inkMass);
  assert.equal(OFFICIAL_GOLDEN_METRICS.schemaVersion, OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION);
  assert.equal(OFFICIAL_GOLDEN_METRICS.goldenKind, 'official-golden');
  assert.equal(OFFICIAL_GOLDEN_METRICS.goldenProvenance, 'official-chrome');
  assert.ok(Object.isFrozen(OFFICIAL_GOLDEN_METRICS));
  assert.equal(typeof computeOfficialGoldenSceneVsChromeMetrics, 'function');
  assert.equal(typeof computeOfficialGoldenVsChromeMetrics, 'function');
  assert.equal(typeof aggregateOfficialGoldenSceneMetrics, 'function');
  assert.equal(typeof buildOfficialGoldenVsChromeArmFromResults, 'function');
});

// --------------------------------------------------------------- 2. identical images

test('m374: identical RGBA at DPR1/DPR2 -> zero paint/blob/ink/inkMass, measured counts, text match, pass; independent recomputation matches', () => {
  const ev1 = makeEvidence('battle', 1);
  // M335 evidence shape: device-px rects + golden nodes + text contents + counts.
  assert.deepEqual(ev1.textNodes, [{ path: 'battle:text:0', textRects: [[10, 10, 30, 12]] }]);
  assert.deepEqual(ev1.goldenNodes, [{
    path: 'battle:text:0',
    style: { fontSize: '12px', opacity: 1 },
    lines: [{ x: 10, baseline: 21, width: 30, text: '1:45' }],
  }]);
  assert.deepEqual(ev1.textContents, [{ id: 'battle:text:0', text: '1:45' }]);

  const golden = goldenImage(1);
  const candidate = goldenImage(1);
  const res = computeOfficialGoldenSceneVsChromeMetrics(makeSceneOptions({ evidence: ev1, goldenImage: golden, candidateImage: candidate }));

  assert.equal(res.schemaVersion, OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION);
  assert.equal(res.scene, 'battle');
  assert.equal(res.dpr, 1);
  assert.equal(res.scale, 1);
  assert.deepEqual(res.viewport, { width: VW, height: VH });
  assert.deepEqual(res.imageSize, { width: VW, height: VH });
  assert.deepEqual(res.metrics, {
    paint: 0,
    blob: 0,
    ink: 0,
    inkMass: 0,
    textRectsCount: 1,
    evaluatedInkMassBands: 1,
    textMismatches: 0,
  });
  assert.deepEqual(res.thresholds, { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15 });
  assert.deepEqual(res.failingMetrics, []);
  assert.equal(res.pass, true);

  // Independent recomputation through compare-metrics directly (semantic equivalence).
  const expectedPaint = computePaintBlob(candidate, golden, { pixelmatch: pixelmatchStub, golden: { nodes: ev1.textNodes } });
  const expectedInk = computeInkShift({ nodes: ev1.textNodes }, candidate, { referencePng: golden, text: true });
  const expectedMass = computeInkMass(ev1.goldenNodes, candidate, golden, { text: true });
  assert.equal(res.metrics.paint, expectedPaint.paint);
  assert.equal(res.metrics.blob, expectedPaint.largest);
  assert.equal(res.metrics.ink, expectedInk.shiftWorst);
  assert.equal(res.metrics.inkMass, expectedMass.inkMassWorst);
  assert.equal(res.metrics.evaluatedInkMassBands, expectedMass.evaluatedBands);

  // Details mirror the M264 computeVsChromeMetrics disclosure fields.
  assert.equal(res.details.paintBlob.paint, 0);
  assert.equal(res.details.paintBlob.largest, 0);
  assert.equal(res.details.paintBlob.diffPixels, 0);
  assert.equal(res.details.paintBlob.textMaskedCount, 1);
  // rect [10,10,30,12] pad=1 -> 32 x 14 px whitened.
  assert.equal(res.details.paintBlob.textMaskedPixels, 448);
  assert.ok(res.details.paintBlob.edgeMaskedCount > 0);
  assert.deepEqual(res.details.paintBlob.thresholds, {
    paintMax: 0.005,
    blobMax: 16,
    blobDelta: 32,
    edgeGradientDelta: 8,
    pixelmatchThreshold: 0.12,
  });
  assert.equal(res.details.ink.enabled, true);
  assert.equal(res.details.ink.shiftWorst, 0);
  assert.deepEqual(res.details.ink.samples, [{ path: 'battle:text:0', dx: 0, dy: 0, worst: 0 }]);
  assert.equal(res.details.inkMass.enabled, true);
  assert.equal(res.details.inkMass.inkMassWorst, 0);
  assert.equal(res.details.inkMass.evaluatedBands, 1);
  assert.equal(res.details.inkMass.skippedLowMassBands, 0);
  assert.deepEqual(res.details.inkMass.rows, [
    { path: 'battle:text:0', text: '1:45', want: 56160, have: 56160, ratio: 1, skip: null },
  ]);
  assert.equal(res.details.textCompared, true);
  assert.deepEqual(res.details.text, { compared: 1, textMismatches: 0, mismatches: [], extraCandidateIds: [], pass: true });
  assert.equal(res.details.textRectFallbackCount, 0);
  assert.equal(res.details.clippedTextBoxCount, 0);
  assert.equal(res.disclosure.goldenKind, 'official-golden');
  assert.equal(res.disclosure.goldenProvenance, 'official-chrome');
  assert.match(res.disclosure.glyphExcluded, /not-applicable-in-vsChrome/);
  assert.match(res.disclosure.maskingNote, /pad=1/);

  // DPR2 evidence: device-px rects scaled by dpr, expected image 160x120.
  const ev2 = makeEvidence('battle', 2);
  assert.deepEqual(ev2.textNodes, [{ path: 'battle:text:0', textRects: [[20, 20, 60, 24]] }]);
  assert.equal(ev2.goldenNodes[0].style.fontSize, '24px');
  assert.deepEqual(ev2.goldenNodes[0].lines, [{ x: 20, baseline: 42, width: 60, text: '1:45' }]);
  const res2 = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev2,
    goldenImage: goldenImage(2),
    candidateImage: goldenImage(2),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(res2.dpr, 2);
  assert.equal(res2.scale, 2);
  assert.deepEqual(res2.imageSize, { width: 160, height: 120 });
  assert.deepEqual(res2.metrics, {
    paint: 0,
    blob: 0,
    ink: 0,
    inkMass: 0,
    textRectsCount: 1,
    evaluatedInkMassBands: 1,
  });
  assert.equal(hasOwn(res2.metrics, 'textMismatches'), false, 'omitted candidateTextContents must not fabricate textMismatches=0');
  assert.equal(res2.details.text, null);
  assert.equal(res2.details.textCompared, false);
  assert.equal(res2.pass, true);
  // rect [20,20,60,24] pad=1 -> 62 x 26 px whitened.
  assert.equal(res2.details.paintBlob.textMaskedPixels, 1612);
});

// --------------------------------------------------------------- 3. paint/blob response

test('m374: pixel differences outside textRects -> paint/blob change; 4x4 boundary passes, 6x6 fails; inside-textRect diff stays masked', () => {
  const ev = makeEvidence('battle', 1);
  const golden = goldenImage(1);

  // 4x4 block outside the textRect/mask: 16 px of 4800 -> paint 16/4800, blob 16 (<=16 passes).
  const spot4 = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, spotDraw(60, 50, 4)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(spot4.metrics.paint, 16 / 4800);
  assert.equal(spot4.metrics.blob, 16);
  assert.equal(spot4.metrics.ink, 0);
  assert.equal(spot4.metrics.inkMass, 0);
  assert.equal(spot4.details.paintBlob.diffPixels, 16);
  assert.equal(spot4.details.paintBlob.paintPass, true);
  assert.equal(spot4.details.paintBlob.blobPass, true);
  assert.deepEqual(spot4.failingMetrics, []);
  assert.equal(spot4.pass, true);

  // 6x6 block: 36 px -> paint 0.0075 (> 0.005) and blob 36 (> 16) both fail.
  const spot6 = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, spotDraw(55, 45, 6)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(spot6.metrics.paint, 36 / 4800);
  assert.equal(spot6.metrics.paint, 0.0075);
  assert.equal(spot6.metrics.blob, 36);
  assert.equal(spot6.details.paintBlob.diffPixels, 36);
  assert.equal(spot6.details.paintBlob.paintPass, false);
  assert.equal(spot6.details.paintBlob.blobPass, false);
  assert.deepEqual(spot6.failingMetrics, ['paint', 'blob']);
  assert.equal(spot6.pass, false);

  // Difference strictly inside the pad=1 textRect mask: whitened on both images -> paint/blob blind.
  const masked = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, whitePixelAt(10, 10)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(masked.metrics.paint, 0);
  assert.equal(masked.metrics.blob, 0);
  assert.equal(masked.details.paintBlob.diffPixels, 0);

  // pixelmatch receives the frozen official pixel options (threshold 0.12) and
  // a fresh diff buffer; bridge never overrides thresholds.
  const calls = [];
  const spy = (a, b, diff, w, h, opts) => {
    calls.push({ w, h, opts, diffLen: diff ? diff.length : -1, aLen: a.length, bLen: b.length });
    return pixelmatchStub(a, b, diff, w, h, opts);
  };
  const spied = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, spotDraw(60, 50, 4)),
    pixelmatch: spy,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].w, VW);
  assert.equal(calls[0].h, VH);
  assert.deepEqual(calls[0].opts, { threshold: 0.12 });
  assert.equal(calls[0].diffLen, VW * VH * 4);
  assert.equal(calls[0].aLen, VW * VH * 4);
  assert.equal(calls[0].bLen, VW * VH * 4);
  assert.equal(spied.metrics.paint, 16 / 4800);
});

// --------------------------------------------------------------- 4. ink / inkMass response

test('m374: glyph shift inside textRect -> ink fails with paint/blob/inkMass clean; dimmer glyph -> inkMass fails with paint/blob/ink clean', () => {
  const ev = makeEvidence('battle', 1);
  const golden = goldenImage(1);

  // Shift glyph 2 CSS px right (still inside the masked textRect): ink=2 (>0.5 fails),
  // paint/blob stay 0 (textRects mask) and inkMass stays 0 (same glyph mass inside band).
  const shiftX = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, shiftedDraw(2, 0)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(shiftX.metrics.paint, 0);
  assert.equal(shiftX.metrics.blob, 0);
  assert.ok(Math.abs(shiftX.metrics.ink - 2) < 1e-9, `ink=${shiftX.metrics.ink}`);
  assert.equal(shiftX.metrics.inkMass, 0);
  assert.deepEqual(shiftX.failingMetrics, ['ink']);
  assert.equal(shiftX.pass, false);
  assert.equal(shiftX.details.ink.samples.length, 1);
  assert.equal(shiftX.details.ink.samples[0].dx > 1.9, true);
  assert.equal(shiftX.details.ink.samples[0].dy, 0);
  assert.deepEqual(shiftX.details.inkMass.rows, [
    { path: 'battle:text:0', text: '1:45', want: 56160, have: 56160, ratio: 1, skip: null },
  ]);

  // Shift glyph 2 CSS px down: ink still flags (>0.5), paint/blob masked, inkMass clean.
  const shiftY = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, shiftedDraw(0, 2)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(shiftY.metrics.paint, 0);
  assert.equal(shiftY.metrics.blob, 0);
  assert.ok(shiftY.metrics.ink > 0.5, `ink=${shiftY.metrics.ink}`);
  assert.equal(shiftY.metrics.inkMass, 0);
  assert.deepEqual(shiftY.failingMetrics, ['ink']);

  // Dimmer glyph at the same position: ink profile shape proportional -> ink=0,
  // ink mass ratio 24960/56160=0.444 -> |ratio-1|=0.5556 (>0.15 fails), paint masked.
  const dimmer = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev,
    goldenImage: golden,
    candidateImage: makeImage(VW, VH, colorDraw(GRAY)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(dimmer.metrics.paint, 0);
  assert.equal(dimmer.metrics.blob, 0);
  assert.equal(dimmer.metrics.ink, 0);
  assert.ok(Math.abs(dimmer.metrics.inkMass - (1 - 24960 / 56160)) < 1e-12, `inkMass=${dimmer.metrics.inkMass}`);
  assert.deepEqual(dimmer.failingMetrics, ['inkMass']);
  assert.equal(dimmer.pass, false);
  assert.deepEqual(dimmer.details.inkMass.rows, [
    { path: 'battle:text:0', text: '1:45', want: 56160, have: 24960, ratio: 0.444, skip: null },
  ]);
  assert.match(dimmer.details.inkMass.inkMassWorstAt, /×0\.444/);

  // Low-mass golden band: evaluatedInkMassBands=0 is honest but unmeasured ->
  // pass must be false (never a silent zero-band pass).
  const lowEv = lowMassEvidence('battle', 1);
  const lowImg = makeImage(VW, VH, (x, y) => (x >= 10 && x < 12 && y >= 10 && y < 12 ? WHITE : BG));
  const low = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: lowEv,
    goldenImage: lowImg,
    candidateImage: makeImage(VW, VH, (x, y) => (x >= 10 && x < 12 && y >= 10 && y < 12 ? WHITE : BG)),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(low.metrics.evaluatedInkMassBands, 0);
  assert.equal(low.metrics.inkMass, 0);
  assert.equal(low.details.inkMass.skippedLowMassBands, 1);
  assert.equal(low.details.inkMass.rows.length, 0);
  assert.deepEqual(low.failingMetrics, ['evaluatedInkMassBands']);
  assert.equal(low.pass, false);
});

// --------------------------------------------------------------- 5. malformed evidence / images

test('m374: missing/malformed evidence, images, pixelmatch and hostile getters fail closed', () => {
  const validOptions = () => makeSceneOptions();
  const validEvidence = () => makeEvidence('battle', 1);
  const baseImage = goldenImage(1);

  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics(), /options must be a plain object|missing field options\.evidence/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics(null), /options must be a plain object/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics('x'), /options must be a plain object/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: undefined }), /options\.evidence/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: null }), /evidence must be a plain object/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: [] }), /evidence must be a plain object/);

  // Missing golden / candidate image (must fail closed, never default or fabricate).
  for (const key of ['goldenImage', 'candidateImage']) {
    const opts = validOptions();
    delete opts[key];
    assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics(opts), new RegExp(`options\\.${key}`), `missing ${key}`);
    assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), [key]: null }), /missing image/, `null ${key}`);
    assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), [key]: {} }), /width\/height/, `empty ${key}`);
  }

  // pixelmatch must be an injected function; invalid return values are rejected by compare-metrics.
  const noPm = validOptions();
  delete noPm.pixelmatch;
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics(noPm), /options\.pixelmatch/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), pixelmatch: 42 }), /pixelmatch must be an injected pixelmatch function/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), pixelmatch: () => 'bad' }), /返回值非法|pixelmatch/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), pixelmatch: () => -1 }), /返回值非法|pixelmatch/);

  // Evidence mutations (hostile metadata / tampered counts / wrong shapes).
  const badEvidenceCases = [
    ['missing scene', (e) => { delete e.scene; }, /evidence\.scene/],
    ['empty scene', (e) => { e.scene = ''; }, /evidence\.scene/],
    ['bad dpr 0', (e) => { e.dpr = 0; }, /evidence\.dpr/],
    ['bad dpr float', (e) => { e.dpr = 1.5; }, /evidence\.dpr/],
    ['bad scale 0', (e) => { e.scale = 0; }, /evidence\.scale/],
    ['bad scale NaN', (e) => { e.scale = Number.NaN; }, /evidence\.scale/],
    ['bad viewport', (e) => { e.viewport = null; }, /evidence\.viewport/],
    ['viewport width 0', (e) => { e.viewport = { width: 0, height: 60 }; }, /evidence\.viewport width\/height/],
    ['fractional expected dims', (e) => { e.viewport = { width: 81, height: 60 }; e.scale = 1.5; }, /non-integer expected image dimensions/],
    ['missing textNodes', (e) => { delete e.textNodes; }, /missing field options\.evidence\.textNodes/],
    ['empty textNodes', (e) => { e.textNodes = []; }, /evidence\.textNodes/],
    ['empty text path', (e) => { e.textNodes[0].path = ''; }, /textNodes\[0\]\.path/],
    ['duplicate text path', (e) => { e.textNodes.push(jsonClone(e.textNodes[0])); }, /duplicate text node path/],
    ['empty textRects', (e) => { e.textNodes[0].textRects = []; }, /textNodes\[0\]\.textRects/],
    ['zero width rect', (e) => { e.textNodes[0].textRects = [[10, 10, 0, 12]]; }, /width\/height must be > 0/],
    ['NaN rect', (e) => { e.textNodes[0].textRects = [[10, 10, Number.NaN, 12]]; }, /must be a finite number/],
    ['short rect', (e) => { e.textNodes[0].textRects = [[10, 10, 30]]; }, /length 4/],
    ['missing goldenNodes', (e) => { delete e.goldenNodes; }, /missing field options\.evidence\.goldenNodes/],
    ['empty goldenNodes', (e) => { e.goldenNodes = []; }, /evidence\.goldenNodes/],
    ['goldenNodes length', (e) => { e.goldenNodes.push(jsonClone(e.goldenNodes[0])); }, /goldenNodes length 2 != textNodes length 1/],
    ['golden path unmatched', (e) => { e.goldenNodes[0].path = 'nope'; }, /has no matching textNode/],
    ['bad fontSize', (e) => { e.goldenNodes[0].style.fontSize = '0px'; }, /style\.fontSize/],
    ['opacity 0.5', (e) => { e.goldenNodes[0].style.opacity = 0.5; }, /style\.opacity must be 1/],
    ['string opacity', (e) => { e.goldenNodes[0].style.opacity = '1'; }, /style\.opacity must be 1/],
    ['empty lines', (e) => { e.goldenNodes[0].lines = []; }, /lines must be a non-empty array/],
    ['line width 0', (e) => { e.goldenNodes[0].lines[0].width = 0; }, /lines\[0\]\.width/],
    ['line x Infinity', (e) => { e.goldenNodes[0].lines[0].x = Number.POSITIVE_INFINITY; }, /lines\[0\]\.x/],
    ['line text empty', (e) => { e.goldenNodes[0].lines[0].text = ''; }, /lines\[0\]\.text/],
    ['empty textContents', (e) => { e.textContents = []; }, /evidence\.textContents/],
    ['textContent empty text', (e) => { e.textContents[0].text = ''; }, /textContents\[0\]\.text/],
    ['textContent id unmatched', (e) => { e.textContents[0].id = 'nope'; }, /has no matching textNode/],
    ['missing counts', (e) => { delete e.counts; }, /missing field options\.evidence\.counts/],
    ['counts.textRectsCount drift', (e) => { e.counts.textRectsCount = 2; }, /counts\.textRectsCount=2 does not match measured textRects total 1/],
    ['counts.evaluatedInkMassBands drift', (e) => { e.counts.evaluatedInkMassBands = 2; }, /counts\.evaluatedInkMassBands=2 does not match goldenNodes length 1/],
    ['negative clippedTextBoxes', (e) => { e.counts.clippedTextBoxes = -1; }, /counts\.clippedTextBoxes/],
    ['missing clippedTextBoxes', (e) => { delete e.counts.clippedTextBoxes; }, /counts\.clippedTextBoxes/],
  ];
  for (const [label, mutate, pattern] of badEvidenceCases) {
    const ev = jsonClone(validEvidence());
    mutate(ev);
    assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: ev }), pattern, label);
  }

  // Prototype-inherited evidence fields are not accepted; Object.create(null) with own fields is.
  const inherited = Object.create(validEvidence());
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: inherited }), /missing field options\.evidence\.scene/);
  const nullProto = Object.assign(Object.create(null), validEvidence());
  const nullProtoRes = computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: nullProto });
  assert.equal(nullProtoRes.pass, true);
  assert.equal(nullProtoRes.metrics.paint, 0);

  // Throwing getters fail closed with a coded error, never crash through.
  const helperThrow = validOptions();
  Object.defineProperty(helperThrow, 'goldenImage', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics(helperThrow), /unreadable/);
  const evidenceThrow = validEvidence();
  Object.defineProperty(evidenceThrow, 'textNodes', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: evidenceThrow }), /unreadable/);
  const nodeThrow = validEvidence();
  Object.defineProperty(nodeThrow.textNodes[0], 'textRects', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), evidence: nodeThrow }), /unreadable/);

  // Malformed RGBA inputs.
  const badImages = [
    ['missing width', { height: VH, data: baseImage.data }, /width\/height/],
    ['float width', { width: 80.5, height: VH, data: baseImage.data }, /width\/height/],
    ['negative height', { width: VW, height: -1, data: baseImage.data }, /width\/height/],
    ['missing data', { width: VW, height: VH }, /data must be/],
    ['float data', { width: VW, height: VH, data: new Float32Array(VW * VH * 4) }, /data must be/],
    ['truncated data', { width: VW, height: VH, data: new Uint8ClampedArray(10) }, /data length 10 != width\*height\*4/],
    ['overlong data', { width: VW, height: VH, data: new Uint8ClampedArray(VW * VH * 4 + 4) }, /data length/],
  ];
  for (const [label, bad, pattern] of badImages) {
    assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), goldenImage: bad }), pattern, `golden ${label}`);
    assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), candidateImage: bad }), pattern, `candidate ${label}`);
  }

  // Dimension mismatch (candidate/golden vs evidence viewport * scale) fails closed.
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    ...validOptions(),
    candidateImage: makeImage(VW - 1, VH, goldenDraw(1)),
  }), /dimension mismatch .* candidate 79x60 != expected 80x60/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    ...validOptions(),
    goldenImage: goldenImage(2),
  }), /dimension mismatch .* golden 160x120 != expected 80x60/);
  const dpr2Opts = makeSceneOptions({ evidence: makeEvidence('battle', 2) });
  dpr2Opts.goldenImage = goldenImage(2);
  dpr2Opts.candidateImage = goldenImage(1);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics(dpr2Opts), /dimension mismatch .* candidate 80x60 != expected 160x120/);

  // decodePng option shape.
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({ ...validOptions(), decodePng: 42 }), /decodePng must be a function/);
});

// --------------------------------------------------------------- 6. injected PNG decoder

test('m374: injected decodePng byte path == RGBA path; raw bytes without decoder and bad decoders fail closed', () => {
  const evidence = makeEvidence('battle', 1);
  const golden = goldenImage(1);
  const candidate = makeImage(VW, VH, spotDraw(60, 50, 4));

  const goldenBytes = new Uint8Array([1, 2, 3, 4]);
  const candidateBytes = Buffer.from([2, 3, 4, 5]);
  const calls = [];
  const decodePng = (bytes) => {
    calls.push(bytes);
    if (bytes[0] === 1) return { width: VW, height: VH, data: golden.data, extra: 'ignored' };
    return { width: VW, height: VH, data: candidate.data, extra: 'ignored' };
  };
  const viaBytes = computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: goldenBytes,
    candidateImage: candidateBytes,
    decodePng,
    pixelmatch: pixelmatchStub,
  });
  assert.equal(calls.length, 2, 'decoder called exactly once per byte image');
  assert.equal(calls[0], goldenBytes);
  assert.equal(calls[1], candidateBytes);
  const viaRgba = computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: golden,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
  });
  assert.deepEqual(viaBytes.metrics, viaRgba.metrics);
  assert.equal(viaBytes.metrics.paint, 16 / 4800);
  assert.equal(viaBytes.metrics.blob, 16);
  assert.deepEqual(viaBytes.failingMetrics, viaRgba.failingMetrics);

  // RGBA inputs never invoke decodePng.
  let called = 0;
  computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: golden,
    candidateImage: candidate,
    decodePng: () => { called += 1; return golden; },
    pixelmatch: pixelmatchStub,
  });
  assert.equal(called, 0);

  // Raw bytes without a decoder, bad decoders and bad decoder results fail closed.
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: goldenBytes,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
  }), /raw PNG bytes require an injected decodePng/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: goldenBytes,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
    decodePng: () => { throw new Error('decode exploded'); },
  }), /decodePng failed: decode exploded/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: goldenBytes,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
    decodePng: () => null,
  }), /decodePng returned null/);
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: goldenBytes,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
    decodePng: () => ({ width: VW, height: VH, data: new Uint8ClampedArray(8) }),
  }), /data length 8 != width\*height\*4/);
});

// --------------------------------------------------------------- 7. textMismatches semantics

test('m374: textMismatches computed only from explicit candidate text table (match/mismatch/missing/extra/map/malformed/omitted)', () => {
  const evidence = makeEvidence('battle', 1);
  const textContents = evidence.textContents;
  assert.deepEqual(textContents, [{ id: 'battle:text:0', text: '1:45' }]);

  const match = compareOfficialGoldenTextContents(textContents, [{ id: 'battle:text:0', text: '1:45' }]);
  assert.deepEqual(match, { compared: 1, textMismatches: 0, mismatches: [], extraCandidateIds: [], pass: true });
  assert.ok(Object.isFrozen(match));
  assert.deepEqual(compareOfficialGoldenTextContents(textContents, { 'battle:text:0': '1:45' }).textMismatches, 0);

  const diff = compareOfficialGoldenTextContents(textContents, [{ id: 'battle:text:0', text: '2:45' }]);
  assert.equal(diff.textMismatches, 1);
  assert.equal(diff.pass, false);
  assert.deepEqual(diff.mismatches, [{ id: 'battle:text:0', goldenText: '1:45', candidateText: '2:45' }]);
  assert.deepEqual(diff.extraCandidateIds, []);

  const missing = compareOfficialGoldenTextContents(textContents, [{ id: 'other:text', text: 'x' }]);
  assert.equal(missing.textMismatches, 1);
  assert.deepEqual(missing.mismatches, [{ id: 'battle:text:0', goldenText: '1:45', candidateText: null }]);
  assert.deepEqual(missing.extraCandidateIds, ['other:text']);

  const extra = compareOfficialGoldenTextContents(textContents, [
    { id: 'battle:text:0', text: '1:45' },
    { id: 'extra:text', text: 'x' },
  ]);
  assert.equal(extra.textMismatches, 0);
  assert.equal(extra.pass, true);
  assert.deepEqual(extra.extraCandidateIds, ['extra:text']);

  // Empty candidate text is a real string mismatch (not skipped).
  const emptyText = compareOfficialGoldenTextContents(textContents, { 'battle:text:0': '' });
  assert.equal(emptyText.textMismatches, 1);
  assert.deepEqual(emptyText.mismatches, [{ id: 'battle:text:0', goldenText: '1:45', candidateText: '' }]);

  assert.throws(() => compareOfficialGoldenTextContents(textContents, []), /candidateTextContents must be non-empty/);
  assert.throws(() => compareOfficialGoldenTextContents(textContents, {}), /candidateTextContents must be non-empty/);
  assert.throws(() => compareOfficialGoldenTextContents(textContents, null), /candidateTextContents must be an array/);
  assert.throws(() => compareOfficialGoldenTextContents(textContents, [
    { id: 'battle:text:0', text: '1:45' },
    { id: 'battle:text:0', text: '1:45' },
  ]), /duplicate candidate text id/);
  assert.throws(() => compareOfficialGoldenTextContents(textContents, [{ id: 'battle:text:0', text: 145 }]), /must be a string/);
  assert.throws(() => compareOfficialGoldenTextContents(textContents, JSON.parse('{"__proto__":"x"}')), /unsafe key/);
  assert.throws(() => compareOfficialGoldenTextContents([], { a: 'b' }), /textContents must be a non-empty array/);
  assert.throws(() => compareOfficialGoldenTextContents([{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }], { a: 'x' }), /duplicate golden text id/);

  // Scene result: mismatch -> textMismatches 1, failing 'text', pass false; details disclose.
  const mismatch = computeOfficialGoldenSceneVsChromeMetrics({
    ...makeSceneOptions({ evidence }),
    candidateTextContents: { 'battle:text:0': '2:45' },
  });
  assert.equal(mismatch.metrics.textMismatches, 1);
  assert.deepEqual(mismatch.failingMetrics, ['text']);
  assert.equal(mismatch.pass, false);
  assert.equal(mismatch.details.textCompared, true);
  assert.equal(mismatch.details.text.textMismatches, 1);
  assert.deepEqual(mismatch.details.text.mismatches, [{ id: 'battle:text:0', goldenText: '1:45', candidateText: '2:45' }]);

  // Omitted candidate text table: no textMismatches key (never fabricated 0).
  const omitted = computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: goldenImage(1),
    candidateImage: goldenImage(1),
    pixelmatch: pixelmatchStub,
  });
  assert.equal(hasOwn(omitted.metrics, 'textMismatches'), false);
  assert.equal(omitted.details.text, null);
  assert.equal(omitted.details.textCompared, false);
  assert.equal(omitted.pass, true);

  // Malformed candidateTextContents option fails closed.
  assert.throws(() => computeOfficialGoldenSceneVsChromeMetrics({
    ...makeSceneOptions({ evidence }),
    candidateTextContents: null,
  }), /candidateTextContents must be an array/);
});

// --------------------------------------------------------------- 8. deep freeze + isolation

test('m374: scene results are deep-frozen independent copies; inputs are never mutated; repeated calls are independent', () => {
  const evidence = makeEvidence('battle', 1);
  const golden = goldenImage(1);
  const candidate = makeImage(VW, VH, spotDraw(60, 50, 4));
  const candidateText = [{ id: 'battle:text:0', text: '1:45' }];
  const evidenceBefore = JSON.stringify(evidence);
  const goldenBefore = golden.data.slice();
  const candidateBefore = candidate.data.slice();
  const textBefore = JSON.stringify(candidateText);

  const res = computeOfficialGoldenSceneVsChromeMetrics({
    evidence,
    goldenImage: golden,
    candidateImage: candidate,
    pixelmatch: pixelmatchStub,
    candidateTextContents: candidateText,
  });
  assert.equal(JSON.stringify(evidence), evidenceBefore, 'evidence input must not be mutated');
  assert.deepEqual(golden.data, goldenBefore, 'golden pixels must not be mutated');
  assert.deepEqual(candidate.data, candidateBefore, 'candidate pixels must not be mutated');
  assert.equal(JSON.stringify(candidateText), textBefore, 'candidate text table must not be mutated');

  // Deep freeze at every nested level (objects and arrays).
  assertDeepFrozen(res, 'scene result');

  // Independent references (no shared objects with constants or inputs).
  assert.notEqual(res.viewport, evidence.viewport);
  assert.notEqual(res.thresholds, OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS);
  assert.notEqual(res.disclosure, OFFICIAL_GOLDEN_METRICS);
  assert.notEqual(res.details.inkMass.rows, undefined);

  // Frozen write attempts throw (ESM strict mode) and leave values intact.
  assert.equal(res.metrics.paint, 16 / 4800);
  assert.throws(() => { res.metrics.paint = 0; }, TypeError);
  assert.throws(() => { res.details.inkMass.rows[0].ratio = 99; }, TypeError);
  assert.throws(() => { res.thresholds.paintMax = 1; }, TypeError);
  assert.throws(() => { res.disclosure.goldenKind = 'dom-mirror'; }, TypeError);
  assert.throws(() => { res.failingMetrics.push('x'); }, TypeError);
  assert.equal(res.metrics.paint, 16 / 4800);

  // Mutating inputs after the call cannot affect the frozen result; a second call
  // yields a fresh independent result equal to the first.
  evidence.textNodes[0].textRects[0][0] = 9999;
  golden.data.fill(0);
  candidate.data.fill(0);
  candidateText[0].text = 'MUTATED';
  assert.equal(res.metrics.paint, 16 / 4800);
  assert.equal(res.details.text.textMismatches, 0);

  const res2 = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: makeEvidence('battle', 1),
    goldenImage: goldenImage(1),
    candidateImage: makeImage(VW, VH, spotDraw(60, 50, 4)),
    pixelmatch: pixelmatchStub,
    candidateTextContents: [{ id: 'battle:text:0', text: '1:45' }],
  });
  assert.notEqual(res2, res);
  assert.notEqual(res2.details.ink.samples, res.details.ink.samples);
  assert.deepEqual(res2.metrics, res.metrics);
  assert.deepEqual(res2.metrics, {
    paint: 16 / 4800,
    blob: 16,
    ink: 0,
    inkMass: 0,
    textRectsCount: 1,
    evaluatedInkMassBands: 1,
    textMismatches: 0,
  });
});

// --------------------------------------------------------------- 9. batch aggregation

test('m374: batch per-DPR aggregation — worst-case across scenes, DPR1+2 required, duplicates/unknown DPR/mixed text/unmeasured inkMass fail closed', () => {
  const cleanEntries = makeBatchEntries();
  const clean = computeOfficialGoldenVsChromeMetrics({ entries: cleanEntries, pixelmatch: pixelmatchStub });
  assert.equal(clean.schemaVersion, OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION);
  assert.equal(clean.goldenKind, 'official-golden');
  assert.equal(clean.goldenProvenance, 'official-chrome');
  assert.equal(clean.results.length, 4);
  assert.equal(clean.results.every((r) => r.pass === true), true);
  assert.deepEqual(clean.perDpr, {
    1: { paint: 0, blob: 0, ink: 0, inkMass: 0, textRectsCount: 2, evaluatedInkMassBands: 2, textMismatches: 0 },
    2: { paint: 0, blob: 0, ink: 0, inkMass: 0, textRectsCount: 2, evaluatedInkMassBands: 2, textMismatches: 0 },
  });
  assert.deepEqual(clean.verdicts, {
    1: { pass: true, failingMetrics: [] },
    2: { pass: true, failingMetrics: [] },
  });
  assert.equal(clean.pass, true);
  assert.deepEqual(clean.thresholds, { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15 });
  assertDeepFrozen(clean, 'batch result');
  assert.notEqual(clean.perDpr[1], clean.results[0].metrics);
  assert.notEqual(clean.results[0].viewport, cleanEntries[0].evidence.viewport);

  // Worst-case (not average/sum) across scenes at the same DPR:
  // battle DPR1 has a 4x4 spot (paint 16/4800, blob 16) while deck DPR1 has a
  // dimmer glyph (inkMass 0.5556); perDpr[1] must take each max independently.
  const entries = makeBatchEntries();
  const battleDpr1 = entries.find((e) => e.evidence.scene === 'battle' && e.evidence.dpr === 1);
  battleDpr1.candidateImage = makeImage(VW, VH, spotDraw(60, 50, 4));
  const deckDpr1 = entries.find((e) => e.evidence.scene === 'deck' && e.evidence.dpr === 1);
  deckDpr1.candidateImage = makeImage(VW, VH, (x, y) => (x >= 12 && x < 38 && y >= 11 && y < 21 ? GRAY : BG));
  const mixed = computeOfficialGoldenVsChromeMetrics({ entries, pixelmatch: pixelmatchStub });
  const battleRes = mixed.results.find((r) => r.scene === 'battle' && r.dpr === 1);
  const deckRes = mixed.results.find((r) => r.scene === 'deck' && r.dpr === 1);
  assert.equal(mixed.perDpr[1].paint, Math.max(battleRes.metrics.paint, deckRes.metrics.paint));
  assert.equal(mixed.perDpr[1].paint, 16 / 4800);
  assert.equal(mixed.perDpr[1].blob, 16);
  assert.equal(mixed.perDpr[1].ink, 0);
  assert.ok(Math.abs(mixed.perDpr[1].inkMass - (1 - 24960 / 56160)) < 1e-12);
  assert.equal(mixed.perDpr[1].textRectsCount, 2);
  assert.equal(mixed.perDpr[1].evaluatedInkMassBands, 2);
  assert.deepEqual(mixed.verdicts[1], { pass: false, failingMetrics: ['inkMass'] });
  assert.deepEqual(mixed.verdicts[2], { pass: true, failingMetrics: [] });
  assert.equal(mixed.pass, false);

  // Failing paint/blob at DPR1 with clean DPR2.
  const entriesFail = makeBatchEntries();
  const battleFail = entriesFail.find((e) => e.evidence.scene === 'battle' && e.evidence.dpr === 1);
  battleFail.candidateImage = makeImage(VW, VH, spotDraw(55, 45, 6));
  const failed = computeOfficialGoldenVsChromeMetrics({ entries: entriesFail, pixelmatch: pixelmatchStub });
  assert.equal(failed.perDpr[1].paint, 36 / 4800);
  assert.equal(failed.perDpr[1].blob, 36);
  assert.deepEqual(failed.verdicts[1], { pass: false, failingMetrics: ['paint', 'blob'] });
  assert.equal(failed.verdicts[2].pass, true);
  assert.equal(failed.pass, false);

  // Missing DPR=2 -> fail closed.
  const onlyDpr1 = cleanEntries.filter((e) => e.evidence.dpr === 1);
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: onlyDpr1, pixelmatch: pixelmatchStub }), /missing results for DPR=2/);

  // Duplicate scene+DPR -> fail closed.
  const dupEntries = [...makeBatchEntries(), makeBatchEntries()[0]];
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: dupEntries, pixelmatch: pixelmatchStub }), /duplicate result for scene "battle" DPR=1/);

  // Unknown DPR (3) -> fail closed in aggregation.
  const ev3 = makeEvidence('battle', 3);
  const entriesDpr3 = [...makeBatchEntries(), {
    evidence: ev3,
    goldenImage: goldenImage(3),
    candidateImage: goldenImage(3),
    candidateTextContents: [{ id: 'battle:text:0', text: '1:45' }],
  }];
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: entriesDpr3, pixelmatch: pixelmatchStub }), /dpr must be one of 1, 2/);

  // Mixed textMismatches presence across scenes at the same DPR -> fail closed.
  const entriesMixedText = makeBatchEntries();
  delete entriesMixedText.find((e) => e.evidence.scene === 'deck' && e.evidence.dpr === 1).candidateTextContents;
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: entriesMixedText, pixelmatch: pixelmatchStub }), /mixed textMismatches presence at DPR=1/);

  // No text tables at all -> textMismatches omitted from perDpr (never fabricated 0).
  const entriesNoText = makeBatchEntries().map((e) => {
    const copy = { ...e };
    delete copy.candidateTextContents;
    return copy;
  });
  const noText = computeOfficialGoldenVsChromeMetrics({ entries: entriesNoText, pixelmatch: pixelmatchStub });
  assert.equal(hasOwn(noText.perDpr[1], 'textMismatches'), false);
  assert.equal(hasOwn(noText.perDpr[2], 'textMismatches'), false);
  assert.equal(noText.pass, true);

  // Text mismatch sums across scenes at the same DPR and fails the verdict.
  const entriesTextFail = makeBatchEntries();
  entriesTextFail.find((e) => e.evidence.scene === 'battle' && e.evidence.dpr === 1).candidateTextContents = [{ id: 'battle:text:0', text: '9:99' }];
  entriesTextFail.find((e) => e.evidence.scene === 'deck' && e.evidence.dpr === 1).candidateTextContents = [{ id: 'deck:text:0', text: 'WRONG' }];
  const textFailed = computeOfficialGoldenVsChromeMetrics({ entries: entriesTextFail, pixelmatch: pixelmatchStub });
  assert.equal(textFailed.perDpr[1].textMismatches, 2);
  assert.equal(textFailed.perDpr[2].textMismatches, 0);
  assert.deepEqual(textFailed.verdicts[1], { pass: false, failingMetrics: ['text'] });
  assert.equal(textFailed.pass, false);

  // Unmeasured inkMass (evaluatedInkMassBands=0) cannot be aggregated/hidden.
  const lowEntries = [];
  for (const scene of ['battle', 'deck']) {
    const lowImg = makeImage(VW, VH, (x, y) => (x >= 10 && x < 12 && y >= 10 && y < 12 ? WHITE : BG));
    for (const dpr of [1, 2]) {
      lowEntries.push({
        evidence: lowMassEvidence(scene, dpr),
        goldenImage: dpr === 1 ? lowImg : makeImage(VW * 2, VH * 2, (x, y) => (x >= 20 && x < 24 && y >= 20 && y < 24 ? WHITE : BG)),
        candidateImage: dpr === 1 ? lowImg : makeImage(VW * 2, VH * 2, (x, y) => (x >= 20 && x < 24 && y >= 20 && y < 24 ? WHITE : BG)),
      });
    }
  }
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: lowEntries, pixelmatch: pixelmatchStub }), /evaluatedInkMassBands=0 \(inkMass unmeasured/);

  // Batch entry errors are wrapped with their entry index.
  const badEntry = makeBatchEntries();
  badEntry[1].candidateImage = makeImage(10, 10, () => BG);
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: badEntry, pixelmatch: pixelmatchStub }), /entries\[1\] failed: .*dimension mismatch/);

  // Batch options fail closed.
  assert.throws(() => computeOfficialGoldenVsChromeMetrics(), /options must be a plain object|options\.entries/);
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: [], pixelmatch: pixelmatchStub }), /options\.entries must be a non-empty array/);
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: [null], pixelmatch: pixelmatchStub }), /options\.entries\[0\] must be an object/);
  assert.throws(() => computeOfficialGoldenVsChromeMetrics({ entries: cleanEntries }), /pixelmatch/);
});

// --------------------------------------------------------------- 10. end-to-end with M335 + M255

test('m374: end-to-end with M335 buildOfficialGoldenVsChromeArm + M255 normalizeVisualEvidence (official-golden arm accepted, over-gate verbatim, text mismatch rejected, dom-mirror rejected)', () => {
  const env = makeFormalEnvManifest();
  const manifest = makeFormalManifest();

  // Clean batch -> arm identical to direct M335 builder, frozen, adapter accepts.
  const cleanEntries = makeBatchEntries();
  const batch = computeOfficialGoldenVsChromeMetrics({ entries: cleanEntries, pixelmatch: pixelmatchStub });
  const arm = buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: batch.results });
  const direct = buildOfficialGoldenVsChromeArm({ manifest, environment: env, perDprMetrics: batch.perDpr });
  assert.deepEqual(arm, direct);
  assertDeepFrozen(arm, 'official-golden arm');
  assert.equal(arm.goldenKind, 'official-golden');
  assert.equal(arm.goldenProvenance, 'official-chrome');
  assert.equal(arm.goldenSource, manifest.goldenSource);
  assert.equal(arm.goldenCorpusHash, manifest.corpusHash);
  assert.deepEqual(arm.goldenEnvironment, env);
  assert.deepEqual(arm.perDpr, batch.perDpr);

  const cleanInput = makeVisualEvidenceInput();
  cleanInput.vsChrome = arm;
  const cleanRes = normalizeVisualEvidence(cleanInput);
  assert.equal(cleanRes.ok, true, JSON.stringify(cleanRes.errors));
  assert.deepEqual(cleanRes.measurements.vsChrome, { paint: 0, blob: 0, inkMass: 0, ink: 0 });
  assert.equal(cleanRes.measurements.disclosure.golden.provenance, 'official-chrome');
  assert.equal(cleanRes.measurements.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(cleanRes.verdicts.vsChrome.pass, true);
  assert.deepEqual(cleanRes.verdicts.vsChrome.thresholds, { paint: 0.005, blob: 16, ink: 0.5, inkMass: 0.15 });

  // Over-gate batch: DPR1 paint/blob fail, DPR2 inkMass fails; arm accepts the
  // measured numbers and the M255 adapter emits them verbatim (pass=false, never clamped).
  const overEntries = makeBatchEntries();
  const overBattle1 = overEntries.find((e) => e.evidence.scene === 'battle' && e.evidence.dpr === 1);
  overBattle1.candidateImage = makeImage(VW, VH, spotDraw(55, 45, 6));
  const overDeck2 = overEntries.find((e) => e.evidence.scene === 'deck' && e.evidence.dpr === 2);
  const dim2 = (x, y) => {
    const x0 = 24;
    const x1 = 76;
    const y0 = 22;
    const y1 = 42;
    return x >= x0 && x < x1 && y >= y0 && y < y1 ? GRAY : BG;
  };
  overDeck2.candidateImage = makeImage(VW * 2, VH * 2, dim2);
  const overBatch = computeOfficialGoldenVsChromeMetrics({ entries: overEntries, pixelmatch: pixelmatchStub });
  assert.equal(overBatch.pass, false);
  assert.deepEqual(overBatch.verdicts[1], { pass: false, failingMetrics: ['paint', 'blob'] });
  assert.deepEqual(overBatch.verdicts[2], { pass: false, failingMetrics: ['inkMass'] });
  const overArm = buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: overBatch.results });
  assert.equal(overArm.perDpr[1].paint, 36 / 4800);
  assert.equal(overArm.perDpr[1].blob, 36);
  assert.ok(Math.abs(overArm.perDpr[2].inkMass - (1 - 24960 / 56160)) < 1e-12);
  const overInput = makeVisualEvidenceInput();
  overInput.vsChrome = overArm;
  const overRes = normalizeVisualEvidence(overInput);
  assert.equal(overRes.ok, true, JSON.stringify(overRes.errors));
  assert.equal(overRes.verdicts.vsChrome.pass, false);
  assert.deepEqual(overRes.verdicts.vsChrome.failingMetrics.slice().sort(), ['blob', 'inkMass', 'paint']);
  assert.equal(overRes.measurements.vsChrome.paint, 36 / 4800);
  assert.equal(overRes.measurements.vsChrome.blob, 36);
  assert.equal(overRes.measurements.vsChrome.ink, 0);
  assert.equal(overRes.measurements.vsChrome.inkMass, overArm.perDpr[2].inkMass);

  // textMismatches > 0 flows into the arm and is rejected by the official M255 adapter.
  const textEntries = makeBatchEntries();
  textEntries.find((e) => e.evidence.scene === 'battle' && e.evidence.dpr === 1).candidateTextContents = [{ id: 'battle:text:0', text: '9:99' }];
  const textBatch = computeOfficialGoldenVsChromeMetrics({ entries: textEntries, pixelmatch: pixelmatchStub });
  assert.equal(textBatch.perDpr[1].textMismatches, 1);
  assert.deepEqual(textBatch.verdicts[1], { pass: false, failingMetrics: ['text'] });
  const textArm = buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: textBatch.results });
  assert.equal(textArm.perDpr[1].textMismatches, 1);
  assert.equal(hasOwn(textArm.perDpr[2], 'textMismatches'), true);
  assert.equal(textArm.perDpr[2].textMismatches, 0);
  const textInput = makeVisualEvidenceInput();
  textInput.vsChrome = textArm;
  const textRes = normalizeVisualEvidence(textInput);
  assert.equal(textRes.ok, false);
  assert.equal(textRes.measurements, null);
  assert.ok(textRes.errors.some((e) => e.code === 'text-mismatch' && e.path === 'vsChrome.perDpr.1.textMismatches'), JSON.stringify(textRes.errors));

  // Omitted text tables -> arm omits textMismatches and the adapter still accepts (optional field).
  const noTextEntries = makeBatchEntries().map((e) => {
    const copy = { ...e };
    delete copy.candidateTextContents;
    return copy;
  });
  const noTextBatch = computeOfficialGoldenVsChromeMetrics({ entries: noTextEntries, pixelmatch: pixelmatchStub });
  const noTextArm = buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: noTextBatch.results });
  assert.equal(hasOwn(noTextArm.perDpr[1], 'textMismatches'), false);
  assert.equal(hasOwn(noTextArm.perDpr[2], 'textMismatches'), false);
  const noTextInput = makeVisualEvidenceInput();
  noTextInput.vsChrome = noTextArm;
  assert.equal(normalizeVisualEvidence(noTextInput).ok, true);

  // M335 builder enforces official-golden provenance / formal env / manifest fields.
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest: { ...manifest, goldenKind: 'dom-mirror' }, environment: env, results: batch.results }), /goldenKind/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest: { ...manifest, goldenProvenance: 'typora' }, environment: env, results: batch.results }), /goldenProvenance/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest: { ...manifest, goldenSource: '' }, environment: env, results: batch.results }), /goldenSource/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest: { ...manifest, corpusHash: 'zz' }, environment: env, results: batch.results }), /corpusHash/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: makeLinuxReferenceEnvManifest(), results: batch.results }), /not formal-clean/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: batch.results.slice(0, 1) }), /missing results for DPR=/);

  // Cross-environment arm is rejected by M255 adapter (full version mismatch).
  const otherEnv = makeFormalEnvManifest((m) => { m.chrome.version = '159.0.8154.999'; });
  const otherArm = buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: otherEnv, results: batch.results });
  const crossInput = makeVisualEvidenceInput();
  crossInput.vsChrome = otherArm;
  const crossRes = normalizeVisualEvidence(crossInput);
  assert.equal(crossRes.ok, false);
  assert.ok(crossRes.errors.some((e) => e.code === 'env-mismatch' && e.path.startsWith('vsChrome.goldenEnvironment')), JSON.stringify(crossRes.errors));
});

// --------------------------------------------------------------- 11. direct helper validation

test('m374: exported helpers validate arguments fail-closed (normalizeOfficialGoldenImage, aggregateOfficialGoldenSceneMetrics, arm wrapper)', () => {
  // normalizeOfficialGoldenImage: returns an independent copy, accepts Buffer data, rejects malformed.
  const img = makeImage(2, 2, () => WHITE);
  const normalized = normalizeOfficialGoldenImage(img, { label: 'goldenImage' });
  assert.equal(normalized.width, 2);
  assert.equal(normalized.height, 2);
  assert.notEqual(normalized.data, img.data);
  normalized.data[0] = 7;
  assert.equal(img.data[0], WHITE[0]);
  const bufferRgba = { width: 2, height: 2, data: Buffer.alloc(16, 9) };
  const normalizedBuf = normalizeOfficialGoldenImage(bufferRgba, { label: 'candidateImage' });
  assert.equal(normalizedBuf.data instanceof Uint8ClampedArray, true);
  assert.equal(normalizedBuf.data[0], 9);
  assert.throws(() => normalizeOfficialGoldenImage(), /missing image/);
  assert.throws(() => normalizeOfficialGoldenImage(null, { label: 'goldenImage' }), /goldenImage: missing image/);
  assert.throws(() => normalizeOfficialGoldenImage(img, { label: '' }), /label must be a non-empty string/);
  assert.throws(() => normalizeOfficialGoldenImage(img, { label: 'x', decodePng: 5 }), /decodePng must be a function/);

  // aggregateOfficialGoldenSceneMetrics: malformed result shapes fail closed.
  const ev1 = makeEvidence('battle', 1);
  const ev2 = makeEvidence('battle', 2);
  const baseResult1 = computeOfficialGoldenSceneVsChromeMetrics(makeSceneOptions({ evidence: ev1 }));
  const baseResult2 = computeOfficialGoldenSceneVsChromeMetrics({
    evidence: ev2,
    goldenImage: goldenImage(2),
    candidateImage: goldenImage(2),
    pixelmatch: pixelmatchStub,
  });
  assert.throws(() => aggregateOfficialGoldenSceneMetrics(), /results must be a non-empty array/);
  assert.throws(() => aggregateOfficialGoldenSceneMetrics([]), /results must be a non-empty array/);
  assert.throws(() => aggregateOfficialGoldenSceneMetrics(null), /results must be a non-empty array/);
  assert.throws(() => aggregateOfficialGoldenSceneMetrics([null, baseResult2]), /results\[0\] must be an object/);
  assert.throws(() => aggregateOfficialGoldenSceneMetrics([baseResult1]), /missing results for DPR=2/);

  const badResults = [
    ['schemaVersion', (r) => { r.schemaVersion = 'other/1'; }, /schemaVersion/],
    ['scene empty', (r) => { r.scene = ''; }, /scene must be a non-empty string/],
    ['dpr bad', (r) => { r.dpr = '1'; }, /dpr must be one of/],
    ['metrics missing', (r) => { delete r.metrics; }, /missing field results\[0\]\.metrics/],
    ['paint NaN', (r) => { r.metrics.paint = Number.NaN; }, /paint must be a non-negative finite number/],
    ['paint negative', (r) => { r.metrics.paint = -0.1; }, /paint must be a non-negative finite number/],
    ['blob float', (r) => { r.metrics.blob = 1.5; }, /blob must be a non-negative integer/],
    ['ink Infinity', (r) => { r.metrics.ink = Number.POSITIVE_INFINITY; }, /ink must be a non-negative finite number/],
    ['inkMass negative', (r) => { r.metrics.inkMass = -1; }, /inkMass must be a non-negative finite number/],
    ['textRectsCount 0', (r) => { r.metrics.textRectsCount = 0; }, /textRectsCount must be a positive integer/],
    ['textMismatches negative', (r) => { r.metrics.textMismatches = -1; }, /textMismatches must be a non-negative integer/],
    ['textMismatches string', (r) => { r.metrics.textMismatches = '0'; }, /textMismatches must be a non-negative integer/],
    ['evaluatedBands 0', (r) => { r.metrics.evaluatedInkMassBands = 0; }, /evaluatedInkMassBands=0 \(inkMass unmeasured/],
  ];
  for (const [label, mutate, pattern] of badResults) {
    const r = jsonClone(baseResult1);
    mutate(r);
    assert.throws(() => aggregateOfficialGoldenSceneMetrics([r, baseResult2]), pattern, label);
  }
  // Throwing getter and prototype inheritance on results fail closed.
  const getterResult = { ...baseResult1 };
  Object.defineProperty(getterResult, 'metrics', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => aggregateOfficialGoldenSceneMetrics([getterResult, baseResult2]), /unreadable/);
  const inheritedResult = Object.create(baseResult1);
  assert.throws(() => aggregateOfficialGoldenSceneMetrics([inheritedResult, baseResult2]), /missing field results\[0\]\.schemaVersion/);

  // Arm wrapper argument validation.
  const env = makeFormalEnvManifest();
  const manifest = makeFormalManifest();
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults(), /options must be a plain object|missing field options\.manifest/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ environment: env, results: [baseResult1, baseResult2] }), /options\.manifest/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest, results: [baseResult1, baseResult2] }), /options\.environment/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env }), /options\.results/);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: [] }), /results must be a non-empty array/);

  // Arm wrapper reaches the M335 builder's positivity guard through honest low-mass results.
  const lowEntries = [];
  for (const scene of ['battle', 'deck']) {
    for (const dpr of [1, 2]) {
      const lowImg = dpr === 1
        ? makeImage(VW, VH, (x, y) => (x >= 10 && x < 12 && y >= 10 && y < 12 ? WHITE : BG))
        : makeImage(VW * 2, VH * 2, (x, y) => (x >= 20 && x < 24 && y >= 20 && y < 24 ? WHITE : BG));
      lowEntries.push({
        evidence: lowMassEvidence(scene, dpr),
        goldenImage: lowImg,
        candidateImage: lowImg,
      });
    }
  }
  const lowResults = lowEntries.map((entry) => computeOfficialGoldenSceneVsChromeMetrics({
    evidence: entry.evidence,
    goldenImage: entry.goldenImage,
    candidateImage: entry.candidateImage,
    pixelmatch: pixelmatchStub,
  }));
  assert.equal(lowResults.every((r) => r.pass === false && r.failingMetrics.includes('evaluatedInkMassBands')), true);
  assert.throws(() => buildOfficialGoldenVsChromeArmFromResults({ manifest, environment: env, results: lowResults }), /evaluatedInkMassBands=0 \(inkMass unmeasured/);
});
