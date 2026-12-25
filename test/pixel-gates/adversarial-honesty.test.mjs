import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  OFFICIAL_GATE_THRESHOLDS,
  IR_VS_OLD_THRESHOLDS,
  computeOfficialVsChrome,
  buildReferenceEdgeMask,
  computeBlobMask,
  largestBlobSize,
  whitenEdgePixels,
  computeRawDeltaStats,
  buildDiffHighlightPng,
  attributeDiffByRegions,
  compareBoxes,
  evaluateVsChromePass,
  evaluateIrVsOldPass,
  makePngLike,
  setPixel,
  fillRect,
  pixelmatchFallback,
  AUDIT_ROOT,
} from './metrics.mjs';
import { parseArgs as parsePixelGatesArgs, safeResolveInside, startStaticServer } from '../../tools/pixel-gates/run-pixel-gates.mjs';
import { parseArgs as parseRemoteArgs } from '../../tools/pixel-gates/run-remote.mjs';

function stubPixelmatchCounter(a, b, out, w, h) {
  let changed = 0;
  for (let i = 0; i < w * h; i += 1) {
    if (a[i * 4] !== b[i * 4] || a[i * 4 + 1] !== b[i * 4 + 1] || a[i * 4 + 2] !== b[i * 4 + 2]) changed += 1;
  }
  return changed;
}

function scatteredDiff(count = 625) {
  const expected = makePngLike(100, 100, [0, 0, 0, 255]);
  const actual = makePngLike(100, 100, [0, 0, 0, 255]);
  let placed = 0;
  for (let y = 0; y < 100 && placed < count; y += 2) {
    for (let x = 0; x < 100 && placed < count; x += 2) {
      setPixel(actual, x, y, [255, 255, 255, 255]);
      placed += 1;
    }
  }
  return { actual, expected };
}

test('adversarial: gate threshold tables are frozen and cannot be tampered at runtime', () => {
  assert.equal(Object.isFrozen(OFFICIAL_GATE_THRESHOLDS), true);
  assert.equal(Object.isFrozen(IR_VS_OLD_THRESHOLDS), true);
  assert.throws(() => { OFFICIAL_GATE_THRESHOLDS.paintMax = 1; }, TypeError);
  assert.equal(OFFICIAL_GATE_THRESHOLDS.paintMax, 0.005);
  assert.equal(OFFICIAL_GATE_THRESHOLDS.blobMax, 16);
  assert.equal(OFFICIAL_GATE_THRESHOLDS.inkMax, 0.5);
  assert.equal(OFFICIAL_GATE_THRESHOLDS.inkMassMax, 0.15);
  assert.equal(OFFICIAL_GATE_THRESHOLDS.boxMaxDelta, 0.5);
});

test('adversarial: looser caller thresholds are clamped to official maxima and reported', () => {
  const { actual, expected } = scatteredDiff(); // paint = 625/10000 = 0.0625 > 0.005
  const r = computeOfficialVsChrome(actual, expected, stubPixelmatchCounter, {
    text: false, paintMax: 1, blobMax: 99999, boxMaxDelta: 999, maxBoxDelta: 10,
  });
  assert.equal(r.paint, 0.0625);
  assert.equal(r.passFlags.paint, false, 'paintMax=1 must not relax the 0.005 gate');
  assert.equal(r.passFlags.box, false, 'boxMaxDelta=999 must not relax the 0.5px gate');
  assert.equal(r.pixelPass, false);
  assert.equal(r.thresholds.paintMax, 0.005);
  assert.equal(r.thresholds.blobMax, 16);
  assert.equal(r.thresholds.boxMaxDelta, 0.5);
  assert.ok(r.thresholdClamped.includes('paintMax'));
  assert.ok(r.thresholdClamped.includes('blobMax'));
  assert.ok(r.thresholdClamped.includes('boxMaxDelta'));
});

test('adversarial: looser ink thresholds and algorithm parameters are clamped (ink/blobDelta/pixelmatch/edge)', () => {
  const { actual, expected } = scatteredDiff();
  const rInk = computeOfficialVsChrome(actual, expected, pixelmatchFallback, {
    text: true, ink: 0.6, inkMass: 0.2, inkMax: 999, inkMassMax: 999,
  });
  assert.equal(rInk.passFlags.ink, false, 'inkMax=999 must not relax the 0.5 gate');
  assert.equal(rInk.passFlags.inkMass, false, 'inkMassMax=999 must not relax the 0.15 gate');
  assert.equal(rInk.thresholds.inkMax, 0.5);
  assert.equal(rInk.thresholds.inkMassMax, 0.15);
  assert.ok(rInk.thresholdClamped.includes('inkMax'));
  assert.ok(rInk.thresholdClamped.includes('inkMassMax'));

  // blobDelta=255 would hide every blob; clamped back to 32 so the 5x4 block still fails blobMax.
  const bigExp = makePngLike(400, 400, [50, 50, 50, 255]);
  const bigAct = makePngLike(400, 400, [50, 50, 50, 255]);
  fillRect(bigAct, 10, 10, 5, 4, [200, 200, 200, 255]);
  const rBlob = computeOfficialVsChrome(bigAct, bigExp, pixelmatchFallback, { text: false, blobDelta: 255 });
  assert.equal(rBlob.blobDelta, 32, 'blobDelta clamped to official 32');
  assert.equal(rBlob.blob, 20);
  assert.equal(rBlob.passFlags.blob, false);
  assert.ok(rBlob.thresholdClamped.includes('blobDelta'));

  // pixelmatchThreshold above official 0.12 must be clamped before it reaches pixelmatch.
  let seenThreshold = null;
  const capturing = (a, b, out, w, h, opts) => { seenThreshold = opts.threshold; return 0; };
  const rPm = computeOfficialVsChrome(makePngLike(8, 8), makePngLike(8, 8), capturing, { text: false, pixelmatchThreshold: 1 });
  assert.equal(seenThreshold, 0.12);
  assert.equal(rPm.thresholds.pixelmatchThreshold, 0.12);
  assert.ok(rPm.thresholdClamped.includes('pixelmatchThreshold'));

  // edgeGradientThreshold below official 8 would whiten more pixels (looser); clamped up to 8.
  const soft = makePngLike(8, 8, [50, 50, 50, 255]);
  fillRect(soft, 4, 0, 4, 8, [55, 55, 55, 255]); // gradient delta 5 < 8: no official edges
  const defaultMask = buildReferenceEdgeMask(soft);
  const laxMask = buildReferenceEdgeMask(soft, { gradientThreshold: 0 });
  assert.deepEqual(Array.from(laxMask), Array.from(defaultMask), 'gradientThreshold=0 clamped to official 8');
});

test('adversarial: non-finite or negative threshold options throw instead of silently changing the gate', () => {
  const { actual, expected } = scatteredDiff(1);
  assert.throws(() => computeOfficialVsChrome(actual, expected, stubPixelmatchCounter, { text: false, paintMax: NaN }), TypeError);
  assert.throws(() => computeOfficialVsChrome(actual, expected, stubPixelmatchCounter, { text: false, blobMax: Infinity }), TypeError);
  assert.throws(() => computeOfficialVsChrome(actual, expected, stubPixelmatchCounter, { text: false, paintMax: -1 }), TypeError);
  assert.throws(() => computeOfficialVsChrome(actual, expected, stubPixelmatchCounter, { text: false, pixelmatchThreshold: NaN }), TypeError);
  assert.throws(() => buildReferenceEdgeMask(makePngLike(4, 4), { gradientThreshold: NaN }), TypeError);
  assert.throws(() => buildReferenceEdgeMask(makePngLike(4, 4), { gradientThreshold: -1 }), TypeError);
  assert.throws(() => computeBlobMask(actual.data, expected.data, new Uint8Array(100 * 100), NaN), TypeError);
});

test('adversarial: invalid pixelmatch return values throw (negative / NaN / greater than total)', () => {
  const a = makePngLike(10, 10, [0, 0, 0, 255]);
  const b = makePngLike(10, 10, [255, 255, 255, 255]);
  assert.throws(() => computeOfficialVsChrome(a, b, () => -5, { text: false }), TypeError);
  assert.throws(() => computeOfficialVsChrome(a, b, () => NaN, { text: false }), TypeError);
  assert.throws(() => computeOfficialVsChrome(a, b, () => 101, { text: false }), TypeError);
  assert.throws(() => computeOfficialVsChrome(a, b, () => 1.5, { text: false }), TypeError);
});

test('adversarial: text=true without finite ink/inkMass fails closed (empty textRects ink=0 trap)', () => {
  const a = makePngLike(10, 10, [7, 7, 7, 255]);
  const b = makePngLike(10, 10, [7, 7, 7, 255]);
  // Missing ink defaults must NOT become a passing 0 (the textRects-empty trap).
  assert.throws(() => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true }), /ink/);
  assert.throws(() => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true, ink: null, inkMass: null }), /ink/);
  assert.throws(() => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true, ink: NaN, inkMass: 0 }), /ink/);
  assert.throws(() => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true, ink: '0.1', inkMass: 0 }), /ink/);
  assert.throws(() => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true, ink: -0.1, inkMass: 0 }), /ink/);
  // Non-boolean text flag must not silently downgrade to notApplicable.
  assert.throws(() => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: 'true', ink: 0.99, inkMass: 0.99 }), TypeError);
  // Genuine finite values at the boundary still pass/fail by the official gates.
  const ok = computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true, ink: 0.5, inkMass: 0.15 });
  assert.equal(ok.passFlags.ink, true);
  assert.equal(ok.passFlags.inkMass, true);
  const bad = computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: true, ink: 0.51, inkMass: 0.15 });
  assert.equal(bad.passFlags.ink, false);
  // text=false stays explicitly notApplicable (official non-text fixture semantics, pinned).
  const na = computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: false, ink: 0.99, inkMass: 0.99 });
  assert.equal(na.ink, 'notApplicable');
  assert.equal(na.textEnabled, false);
});

test('adversarial: evaluateVsChromePass / evaluateIrVsOldPass reject null and non-number metrics (no coercion greens)', () => {
  const base = { paint: 0, blob: 0, maxBoxDelta: 0, textEnabled: false };
  assert.equal(evaluateVsChromePass({ ...base, paint: null }), false, 'null paint must not coerce to 0');
  assert.equal(evaluateVsChromePass({ ...base, paint: '0' }), false);
  assert.equal(evaluateVsChromePass({ ...base, paint: -0.001 }), false);
  assert.equal(evaluateVsChromePass({ ...base, blob: null }), false);
  assert.equal(evaluateVsChromePass({ ...base, textEnabled: true, inkValue: null, inkMassValue: null }), false);
  assert.equal(evaluateVsChromePass({ ...base, textEnabled: true, inkValue: 0.1, inkMassValue: 0.1 }), true);
  // maxBoxDelta: null = explicitly not measured (skip); undefined = malformed record (fail).
  assert.equal(evaluateVsChromePass({ ...base, maxBoxDelta: null }), true);
  assert.equal(evaluateVsChromePass({ paint: 0, blob: 0, textEnabled: false }), false);

  assert.equal(evaluateIrVsOldPass({ diffGt4Pixels: 0, maxDelta: null }), false, 'null maxDelta must not coerce through <=2');
  assert.equal(evaluateIrVsOldPass({ diffGt4Pixels: 0 }), false);
  assert.equal(evaluateIrVsOldPass({ diffGt4Pixels: 0, maxDelta: 2 }), true);
  assert.equal(evaluateIrVsOldPass({ diffGt4Pixels: '0', maxDelta: 0 }), false);
});

test('adversarial: compareBoxes rejects NaN/missing/string coordinates, duplicate ids and non-arrays', () => {
  const ref = [{ id: 'a', x: 10, y: 20, width: 30, height: 40 }];
  assert.throws(() => compareBoxes(ref, [{ id: 'a', x: NaN, y: 20, width: 30, height: 40 }]), /finite/);
  assert.throws(() => compareBoxes(ref, [{ id: 'a', x: 10, y: 20, height: 40 }]), /finite/);
  assert.throws(() => compareBoxes(ref, [{ id: 'a', x: '10', y: 20, width: 30, height: 40 }]), /finite/);
  assert.throws(() => compareBoxes(ref, [{ id: 'a', x: Infinity, y: 20, width: 30, height: 40 }]), /finite/);
  assert.throws(
    () => compareBoxes([ref[0], { id: 'a', x: 0, y: 0, width: 1, height: 1 }], ref),
    /duplicate/,
  );
  assert.throws(
    () => compareBoxes(ref, [ref[0], { id: 'a', x: 0, y: 0, width: 1, height: 1 }]),
    /duplicate/,
  );
  assert.throws(() => compareBoxes(null, null), TypeError);
  assert.throws(() => compareBoxes({}, []), TypeError);
});

test('adversarial: compareBoxes tolerance cannot exceed 0.5px (no DPR relaxation) and empty-empty does not pass', () => {
  const ref = [{ id: 'a', x: 10, y: 20, width: 30, height: 40 }];
  const shifted = [{ id: 'a', x: 11, y: 20, width: 30, height: 40 }]; // +1px
  const lax = compareBoxes(ref, shifted, { tolerance: 999 });
  assert.equal(lax.tolerance, 0.5, 'effective tolerance clamped to official 0.5');
  assert.equal(lax.requestedTolerance, 999);
  assert.equal(lax.toleranceClamped, true);
  assert.equal(lax.pass, false, '1px shift must fail even when caller asks for tolerance=999');
  assert.throws(() => compareBoxes(ref, shifted, { tolerance: NaN }), TypeError);
  assert.throws(() => compareBoxes(ref, shifted, { tolerance: Infinity }), TypeError);
  assert.throws(() => compareBoxes(ref, shifted, { tolerance: -1 }), TypeError);

  const empty = compareBoxes([], []);
  assert.equal(empty.pass, false, 'empty-vs-empty boxes must not vacuously pass the gate');
  assert.equal(empty.comparedCount, 0);
});

test('adversarial: raw stats and blob helpers validate dimensions and buffer lengths', () => {
  assert.throws(() => computeRawDeltaStats(new Uint8Array(0), new Uint8Array(0), 0, 10), TypeError);
  assert.throws(() => computeRawDeltaStats(new Uint8Array(100), new Uint8Array(100), 2.5, 10), TypeError);
  assert.throws(() => computeRawDeltaStats(null, new Uint8Array(4), 1, 1), TypeError);
  assert.throws(() => largestBlobSize(null, 10, 10), TypeError);
  assert.throws(() => largestBlobSize(new Uint8Array(10), 10, 10), /length/);
  assert.throws(() => largestBlobSize(new Uint8Array(100), 0, 10), TypeError);
  const a = makePngLike(4, 4);
  assert.throws(() => computeBlobMask(a.data, a.data, new Uint8Array(3), 32), /length/);
  assert.throws(() => whitenEdgePixels(new Uint8Array(8), new Uint8Array(8), new Uint8Array(4)), /length/);
});

test('adversarial: highlight/attribution helpers reject dimension mismatch and honor deltaThreshold', () => {
  const big = makePngLike(10, 10, [0, 0, 0, 255]);
  const small = makePngLike(2, 2, [0, 0, 0, 255]);
  assert.throws(() => buildDiffHighlightPng(big, small), /dimension mismatch/);
  assert.throws(() => attributeDiffByRegions(big, small, {}, {}), /dimension mismatch/);

  const x = makePngLike(4, 4, [0, 0, 0, 255]);
  const y = makePngLike(4, 4, [5, 5, 5, 255]); // uniform delta 5
  assert.throws(() => attributeDiffByRegions(x, y, {}, { cssScale: 0 }), TypeError);
  assert.throws(() => attributeDiffByRegions(x, y, {}, { cssScale: NaN }), TypeError);
  const at4 = attributeDiffByRegions(x, y, {}, { deltaThreshold: 4 });
  const at8 = attributeDiffByRegions(x, y, {}, { deltaThreshold: 8 });
  assert.equal(at4.regions.outsideRegions.diffGt4Pixels, 16);
  assert.equal(at8.regions.outsideRegions.diffGt4Pixels, 0, 'reported deltaThreshold must be the one actually applied');
  assert.equal(at8.deltaThreshold, 8);
});

test('adversarial: computeOfficialVsChrome validates caller diffPng size and never mutates inputs', () => {
  const a = makePngLike(8, 8, [10, 10, 10, 255]);
  const b = makePngLike(8, 8, [10, 10, 10, 255]);
  fillRect(b, 4, 0, 4, 8, [240, 240, 240, 255]);
  assert.throws(
    () => computeOfficialVsChrome(a, b, stubPixelmatchCounter, { text: false, diffPng: { width: 2, height: 2, data: new Uint8Array(16) } }),
    /diffPng/,
  );
  const aBefore = Array.from(a.data);
  const bBefore = Array.from(b.data);
  // Identical inputs: paint must be 0 and neither buffer may be whitened in place.
  const r = computeOfficialVsChrome(a, a, stubPixelmatchCounter, { text: false });
  assert.equal(r.paint, 0);
  assert.deepEqual(Array.from(a.data), aBefore, 'actual input buffer must not be whitened in place');
  assert.deepEqual(Array.from(b.data), bBefore, 'expected (golden) input buffer must not be whitened in place');
});

test('adversarial: metrics module stays pure Node (no browser globals, no eval, no fs/http imports)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'metrics.mjs'), 'utf8');
  assert.equal(/\beval\s*\(/.test(src), false);
  assert.equal(/\bnew\s+Function\b/.test(src), false);
  assert.equal(/\bwindow\b/.test(src), false);
  assert.equal(/\bdocument\b/.test(src), false);
  assert.equal(/from\s+['"]node:/.test(src), false, 'metrics.mjs must not import node: builtins (golden self-generation stays impossible)');
  assert.equal(src.includes('\r'), false, 'metrics.mjs must use LF line endings');
});

test('adversarial: run-pixel-gates parseArgs rejects missing values, unknown state and sloppy samples', () => {
  const tmp = os.tmpdir();
  assert.throws(() => parsePixelGatesArgs(['--out']), /--out requires a value/);
  assert.throws(() => parsePixelGatesArgs(['--out', tmp, '--typora-root']), /--typora-root requires a value/);
  assert.throws(() => parsePixelGatesArgs(['--out', tmp, '--state', 'bogus']), /--state must be/);
  assert.throws(() => parsePixelGatesArgs(['--out', tmp, '--samples', 'abc']), /--samples/);
  assert.throws(() => parsePixelGatesArgs(['--out', tmp, '--samples', '1.5']), /--samples/);
  assert.throws(() => parsePixelGatesArgs(['--out', tmp, '--samples', '-1']), /--samples/);
  assert.throws(() => parsePixelGatesArgs(['--bogus']), /unknown argument/);
  const ok = parsePixelGatesArgs(['--out', tmp, '--state', 'updated', '--samples', '0']);
  assert.equal(ok.state, 'updated');
  assert.equal(ok.samples, 0);
  assert.equal(ok.out, path.resolve(tmp));
});

test('adversarial: run-remote parseArgs rejects shell-injectable state and invalid samples', () => {
  const tmp = os.tmpdir();
  assert.throws(() => parseRemoteArgs(['--typora-root', tmp, '--state', 'base;id']), /--state must be/);
  assert.throws(() => parseRemoteArgs(['--typora-root', tmp, '--state', '$(id)']), /--state must be/);
  assert.throws(() => parseRemoteArgs(['--typora-root', tmp, '--samples', 'NaN']), /--samples/);
  assert.throws(() => parseRemoteArgs(['--typora-root', tmp, '--samples', '-1']), /--samples/);
  assert.throws(() => parseRemoteArgs(['--out']), /--out requires a value/);
  const ok = parseRemoteArgs(['--typora-root', tmp, '--state', 'base', '--samples', '12']);
  assert.equal(ok.state, 'base');
  assert.equal(ok.samples, 12);
});

test('adversarial: safeResolveInside blocks traversal (including prefix-sibling tricks)', () => {
  const root = path.resolve(os.tmpdir(), 'pg-root');
  assert.equal(safeResolveInside(root, '../secret.txt'), null);
  assert.equal(safeResolveInside(root, 'sub/../../secret.txt'), null);
  assert.equal(safeResolveInside(root, '..'), null);
  assert.equal(safeResolveInside(`${root}-evil`, 'file.txt') !== null, true, 'sanity: unrelated root resolves inside itself');
  assert.equal(safeResolveInside(root, '../pg-root-evil/file.txt'), null, 'prefix sibling must not pass the containment check');
  assert.equal(safeResolveInside(root, 'a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.equal(safeResolveInside(root, '.'), root);
});

function httpGet(origin, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(reqPath, origin), (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

test('adversarial: static server refuses symlink escapes out of the served root', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-static-'));
  const protoDir = path.join(tmp, 'audit', 'prototypes', 'pixel-gates');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(protoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(protoDir, 'index.html'), '<h1>ok</h1>\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'SECRET\n', 'utf8');
  const linkPath = path.join(protoDir, 'link');
  let server = null;
  try {
    fs.symlinkSync(outsideDir, linkPath, 'junction');
    server = await startStaticServer({ auditRoot: path.join(tmp, 'audit'), typoraRoot: tmp });
    const ok = await httpGet(server.origin, '/index.html');
    assert.equal(ok.status, 200);
    assert.ok(ok.body.includes('ok'));
    const escaped = await httpGet(server.origin, '/link/secret.txt');
    assert.equal(escaped.status, 404, 'symlink target outside the served root must be refused');
    assert.equal(escaped.body.includes('SECRET'), false);
  } finally {
    if (server) await server.close();
    try { fs.unlinkSync(linkPath); } catch { /* junction may already be gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
