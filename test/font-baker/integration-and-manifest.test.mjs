import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  encodeFontMetricsBinary,
  decodeFontMetricsBinary,
  toAdvanceCacheOptions,
  createFontMetricsAdvanceCache,
  lookupAdvance,
  lookupKern,
  measureTextWidthOffline,
} from '../../tools/font-baker/format-fbm.mjs';
import { createAdvanceCache, kerningPairKey } from '../../src/text-l1/advance-cache.mjs';
import { penRun, measureSlotText } from '../../src/text-l1/pen-run.mjs';
import {
  FontGenerationController,
  computeFontProfileHash,
  matchFontProfile,
} from '../../src/text-l1/font-generation.mjs';
import os from 'node:os';
import {
  buildFontBakeTasks,
  buildCharsetCodePoints,
  buildRandomStrings,
  extractGameHanCharacters,
  parseCliArgs,
  runFontBake,
} from '../../tools/font-baker/run-font-bake.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'font-bake');

function buildFixturePackage() {
  const style = {
    fontFamily: '"DejaVu Sans", sans-serif',
    fontSize: '16px',
    fontWeight: '400',
    fontStyle: 'normal',
    letterSpacing: '0px',
    fontKerning: 'normal',
  };
  return {
    style,
    fontSizePx: 16,
    metricsRev: 7,
    epoch: 3,
    revision: 9,
    referenceProbes: [
      { probeString: '0', advance: 10.171875 },
      { probeString: 'W', advance: 15.53125 },
      { probeString: '中', advance: 16 },
    ],
    codePoints: [0x20, 0x30, 0x31, 0x41, 0x42, 0x54, 0x56, 0x6f, 0x4e00, 0x4e2d, 0x56fd],
    advances: [3.21875, 10.171875, 10.171875, 10.9453125, 10.9765625, 9.3828125, 10.9453125, 10.9375, 16, 16, 16],
    kernPairs: [
      [0x41, 0x56, -1.0234375],
      [0x54, 0x6f, -0.5234375],
    ],
    fontMetrics: { ascent: 14.8, descent: 3.9, strutAscent: 15, normalLineHeight: 19, lineAscent: 16, lineBoxHeight: 19, xHeight: 8.3, chWidth: 10.17, spaceWidth: 3.2 },
  };
}

test('toAdvanceCacheOptions feeds createAdvanceCache directly; base advance, kern, and missing-value policies match design', () => {
  const input = buildFixturePackage();
  const decoded = decodeFontMetricsBinary(encodeFontMetricsBinary(input));
  const options = toAdvanceCacheOptions(decoded);
  const cache = createAdvanceCache(options);
  const fk = decoded.fontKeyId;

  assert.equal(cache.defaultFontKeyId, fk);
  assert.equal(cache.hasKerning, true);
  assert.equal(cache.boundMetricsRev, 7, 'cache bound metricsRev comes from generation controller (decoded.metricsRev)');

  for (let i = 0; i < input.codePoints.length; i += 1) {
    const cp = input.codePoints[i];
    const expected = Math.fround(input.advances[i]);
    assert.equal(cache.resolveBaseAdvance(fk, cp), expected, `base advance cp=${cp}`);
    assert.equal(cache.advanceOf(fk, cp, -1), expected, `advanceOf without prev cp=${cp}`);
  }

  assert.equal(cache.getKerning(fk, 0x41, 0x56), Math.fround(-1.0234375), 'kern AV');
  assert.equal(cache.advanceOf(fk, 0x56, 0x41), Math.fround(Math.fround(10.9453125) + Math.fround(-1.0234375)), 'advanceOf(V, prev=A) = adv(V) + kern(AV)');
  assert.equal(cache.resolveBaseAdvance(undefined, 0x41), Math.fround(10.9453125), 'default fontKeyId fallback to pkg.fontKeyId works via advanceResolver when fontKeyId is undefined');
  assert.equal(cache.getKerning(fk, 0x41, 0x42), 0, 'unlisted kern pair returns 0');
  assert.equal(cache.getKerning(999, 0x41, 0x56), 0, 'unknown fontKeyId kern falls back to 0');
  assert.equal(cache.advance(0x41, 0x56, 999), 0, 'advance(left, right, unknownFontKeyId) kern falls back to 0');
  assert.equal(cache.advanceOf(fk, 0x4e2d, 0x41), 16, 'unlisted CJK-after-Latin kern contributes 0');

  // Default explicit miss policy for unbaked code points
  assert.equal(cache.getCharAdvance(fk, 0x9fff), undefined, 'getCharAdvance explicit miss is undefined');
  assert.equal(cache.resolveBaseAdvance(fk, 0x9fff), undefined, 'resolveBaseAdvance explicit miss is undefined');
  assert.equal(cache.advanceOf(fk, 0x9fff, 0x41), undefined, 'advanceOf propagates missing base advance as undefined');
  assert.equal(lookupAdvance(decoded, 0x9fff), undefined);
  assert.equal(measureTextWidthOffline(decoded, '中'), 16);
  assert.equal(measureTextWidthOffline(decoded, '中😀'), null, 'measureTextWidthOffline returns null on unbaked char by default');

  const out = new Float32Array(16);
  assert.equal(cache.fillAdvances(fk, 'AV中😀', out), -1, 'fillAdvances returns -1 explicit miss when string contains unbaked code point');

  // Explicit opt-in fallbackAdvance: numeric and "space"
  const fbNum = createAdvanceCache(toAdvanceCacheOptions(decoded, { fallbackAdvance: 8.5 }));
  assert.equal(fbNum.resolveBaseAdvance(fk, 0x9fff), 8.5);
  assert.equal(fbNum.advanceOf(fk, 0x9fff, 0x41), 8.5);
  const fbSpace = createAdvanceCache(toAdvanceCacheOptions(decoded, { fallbackAdvance: 'space' }));
  assert.equal(fbSpace.resolveBaseAdvance(fk, 0x9fff), Math.fround(3.21875));

  // Explicit query policy metadata exposed on cacheOptions for callers wanting font-scoped keys
  assert.equal(options.kerningTable.fontKeyId, fk);
});

test('AdvanceCache and penRun / measureSlotText consume prebaked package with exact F32 step values and zero new cache misses', () => {
  const decoded = decodeFontMetricsBinary(encodeFontMetricsBinary(buildFixturePackage()));
  const fk = decoded.fontKeyId;
  const cache = createFontMetricsAdvanceCache(decoded);

  const expectedAv = Math.fround(Math.fround(10.9453125) + Math.fround(-1.0234375));
  const out = new Float64Array(8);
  assert.equal(cache.fillAdvances(fk, 'AV中', out), 3);
  assert.deepEqual(Array.from(out.subarray(0, 3)), [10.9453125, expectedAv, 16]);

  const pen = penRun({
    text: 'AV中',
    fontKeyId: fk,
    advancesRef: cache,
    letterSpacing: 0,
    whiteSpace: 'nowrap',
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    prebakedVerified: true,
  });
  assert.equal(pen.fastPath, true);
  assert.equal(pen.tier, 1);
  assert.deepEqual(Array.from(pen.advances), [10.9453125, expectedAv, 16]);
  assert.equal(pen.naturalWidth, Math.fround(Math.fround(10.9453125 + expectedAv) + 16));

  const missesBefore = cache.misses;
  cache.fillAdvances(fk, 'AV中AV', new Float64Array(16));
  assert.equal(cache.misses, missesBefore, 'warm repeated advance queries hit cache without char misses');

  const slot = measureSlotText({
    text: 'To',
    fontKeyId: fk,
    advancesRef: cache,
    letterSpacing: 0,
    whiteSpace: 'nowrap',
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    prebakedVerified: true,
  });
  assert.equal(slot.fastPath, true);
  assert.equal(slot.tier, 1);

  const lsPen = penRun({
    text: 'AV',
    fontKeyId: fk,
    advancesRef: cache,
    letterSpacing: 2,
    whiteSpace: 'nowrap',
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    prebakedVerified: true,
  });
  assert.equal(lsPen.naturalWidth, measureTextWidthOffline(decoded, 'AV', { letterSpacingPx: 2 }));
});

test('fontProfileHash stability and sensitivity; metricsRev / profileHash generation changes invalidate AdvanceCache entries', () => {
  const decoded = decodeFontMetricsBinary(encodeFontMetricsBinary(buildFixturePackage()));
  const fk = decoded.fontKeyId;

  const h1 = computeFontProfileHash(decoded.referenceProbes);
  const h2 = computeFontProfileHash(decoded.referenceProbes);
  assert.equal(h1, decoded.fontProfileHash);
  assert.equal(h1, h2);

  const changedProbeValue = decoded.referenceProbes.map((p, i) => (i === 1 ? { ...p, advance: p.advance + 0.125 } : p));
  assert.notEqual(computeFontProfileHash(changedProbeValue), h1, 'reference probe advance change changes fontProfileHash');
  const changedProbeOrder = [decoded.referenceProbes[1], decoded.referenceProbes[0], ...decoded.referenceProbes.slice(2)];
  assert.notEqual(computeFontProfileHash(changedProbeOrder), h1, 'reference probe order change changes fontProfileHash');

  const bin1 = encodeFontMetricsBinary(buildFixturePackage());
  const bin2 = encodeFontMetricsBinary(buildFixturePackage());
  assert.equal(Buffer.compare(Buffer.from(bin1), Buffer.from(bin2)), 0, 'repeated bake of same data yields identical binary');
  assert.equal(decodeFontMetricsBinary(bin1).fontProfileHash, decodeFontMetricsBinary(bin2).fontProfileHash);
  assert.equal(decodeFontMetricsBinary(bin1).metricsRev, decodeFontMetricsBinary(bin2).metricsRev);

  const generation = new FontGenerationController({
    epoch: decoded.epoch,
    metricsRev: decoded.metricsRev,
    revision: decoded.revision,
    referenceProbes: decoded.referenceProbes,
  });
  const cache = createAdvanceCache(toAdvanceCacheOptions(decoded, { generation }));

  assert.ok(cache.resolveBaseAdvance(fk, 0x41) !== undefined);
  assert.equal(cache.getCharAdvance(fk, 0x41) !== undefined, true, 'char cache is preloaded/hit after resolve');
  generation.bumpMetricsRev();
  assert.equal(cache.getCharAdvance(fk, 0x41), undefined, 'metricsRev bump invalidates cached char entries (syncs on lookup)');
  assert.equal(cache.boundMetricsRev, decoded.metricsRev + 1, 'cache tracks generation metricsRev bump after sync');
  assert.equal(cache.getRun('AV', fk, 0, decoded.metricsRev + 1), undefined, 'run cache lookup with new metricsRev also misses');

  cache.setCharAdvance(fk, 0x41, 10.9453125);
  const matchOk = generation.verifyFontProfile(decoded.referenceProbes, 0, decoded.referenceProbes);
  assert.equal(matchOk.match, true);
  assert.equal(generation.prebakedVerified, true);

  const driftedProbes = decoded.referenceProbes.map((p, i) => (i === 0 ? { ...p, advance: p.advance + 1 } : p));
  const matchFail = generation.verifyFontProfile(decoded.referenceProbes, 0, driftedProbes);
  assert.equal(matchFail.match, false);
  assert.equal(generation.prebakedVerified, false, 'failed verifyFontProfile marks prebakedVerified=false and invalidates');

  const standaloneMatch = matchFontProfile(decoded.fontProfileHash, 0, decoded.referenceProbes);
  assert.equal(standaloneMatch.match, true);

  // Generation invalidation rehydrates char cache from static prebaked advanceTable (same metricsRev semantics)
  generation.invalidate({ reason: 'fonts-loaded' });
  assert.equal(cache.getCharAdvance(fk, 0x41), undefined, 'epoch invalidate drops char cache LRU');
  assert.equal(cache.resolveBaseAdvance(fk, 0x41), 10.9453125, 'static prebaked advanceTable remains the base source after LRU invalidation');
});

test('pure bake helpers (charset, Han extraction, seeded random strings, CLI parsing) are deterministic and enforce limits', () => {
  const gamesRoot = process.env.AUDIT_GAMES_ROOT || path.resolve(AUDIT_DIR, '..', 'games');
  const hasGames = fs.existsSync(path.join(gamesRoot, 'clash-royale', 'src')) && fs.existsSync(path.join(gamesRoot, 'boxhead', 'src'));
  if (hasGames) {
    const han = extractGameHanCharacters({ gamesRoot, maxHan: 50 });
    assert.equal(han.codePoints.length, 50);
    assert.equal(han.totalUniqueHan >= 50, true);
    assert.equal(han.truncated, true);
    const hanAgain = extractGameHanCharacters({ gamesRoot, maxHan: 50 });
    assert.deepEqual(han.codePoints, hanAgain.codePoints, 'Han selection is deterministic by frequency then codePoint');
  }

  const baseCps = buildCharsetCodePoints([]);
  assert.ok(baseCps.includes(0x20) && baseCps.includes(0x7e), 'ASCII 0x20..0x7E included');
  for (let cp = 0x20; cp <= 0x7e; cp += 1) assert.equal(baseCps.includes(cp), true);
  assert.ok(baseCps.includes(0xff10), 'fullwidth digits included');
  assert.equal(new Set(baseCps).size, baseCps.length, 'charset deduplicated');

  const stringsA = buildRandomStrings([65, 66, 67, 0x4e00], { count: 200, seed: 123 });
  const stringsB = buildRandomStrings([65, 66, 67, 0x4e00], { count: 200, seed: 123 });
  assert.deepEqual(stringsA, stringsB);
  assert.equal(stringsA.length, 200);
  for (const s of stringsA) {
    const len = Array.from(s).length;
    assert.ok(len >= 1 && len <= 30);
  }

  const cli = parseCliArgs(['--out', 'tmp/x', '--sizes', '12,16,24', '--families', 'sans-serif;monospace', '--max-han', '300']);
  assert.deepEqual(cli.fontSizes, [12, 16, 24]);
  assert.deepEqual(cli.fontFamilies, ['sans-serif', 'monospace']);
  assert.equal(cli.maxHan, 300);

  const tasks = buildFontBakeTasks({ fontFamilies: ['sans-serif'], fontSizes: [12, 16] });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].id, tasks[0].id);
  assert.notEqual(tasks[0].fontMetricsId, tasks[1].fontMetricsId);
});

test('runFontBake end-to-end orchestration works with injected runInPage (pure Node, no browser) and writes self-consistent artifacts', async (t) => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'm56-font-bake-test-'));
  t.after(() => { fs.rmSync(tmpOut, { recursive: true, force: true }); });

  const seenPayloads = [];
  const result = await runFontBake({
    outDir: tmpOut,
    fontFamilies: ['"DejaVu Sans", sans-serif'],
    fontSizes: [16],
    maxHan: 20,
    sampleCount: 10,
    generatedAt: '2026-12-24',
    runInPage: async (payload) => {
      seenPayloads.push(payload);
      const cps = payload.codePoints;
      const advances = cps.map((cp) => (cp >= 0x4e00 ? 16 : 8 + (cp % 5) * 0.5));
      const probes = payload.referenceProbeStrings.map((s, i) => ({ probeString: s, advance: 10 + i * 0.25 }));
      const style = { ...payload.tasks[0].style };
      const binary = encodeFontMetricsBinary({
        style,
        fontFamily: payload.tasks[0].fontFamily,
        fontString: payload.tasks[0].fontString,
        fontSizePx: payload.tasks[0].fontSizePx,
        metricsRev: payload.metricsRevInitial,
        referenceProbes: probes,
        fontKerning: payload.tasks[0].fontKerning,
        codePoints: cps,
        advances,
        kernPairs: [[0x41, 0x56, -1]],
        metadata: { excludedCodePoints: [], mock: true },
      });
      const dec = decodeFontMetricsBinary(binary);
      return {
        userAgent: 'mock-chromium-in-node-test',
        platform: 'test',
        devicePixelRatio: 1,
        hardwareConcurrency: 4,
        baseUrlUsed: 'http://127.0.0.1:0/',
        results: [{
          id: payload.tasks[0].id,
          fbmBase64: Buffer.from(binary).toString('base64'),
          fontKeyId: dec.fontKeyId,
          fontFamily: dec.fontFamily,
          fontString: dec.fontString,
          fontSizePx: dec.fontSizePx,
          fontKerning: dec.fontKerning,
          fontProfileHash: dec.fontProfileHash,
          advanceCount: cps.length,
          excludedCodePoints: [],
          widthError: { count: 10, p50: 0, p95: 0, max: 0, pass: true, unit: 'px', thresholdPx: 0.5 },
          targetWidthError: { count: 1, p50: 0, p95: 0, max: 0, worst: { text: 'AV', absErrorPx: 0 } },
          naiveAdvanceOnlyError: { count: 10, max: 1 },
          stressWidthError5000: { count: 5, p50: 0, p95: 0, max: 0 },
          letterSpacingProbe: { letterSpacingPx: 2, maxErrorPx: 0 },
          generationCheck: {
            twoDecodeHashStable: true,
            twoDecodeMetricsRevStable: true,
            referenceProbeMutationChangesHash: true,
            hashFromProbesMatchesHeader: true,
          },
          elapsedMs: 1,
        }],
      };
    },
  });

  assert.equal(seenPayloads.length, 1);
  assert.ok(seenPayloads[0].tasks.length === 1);
  assert.equal(result.manifest.totals.overallPass, true);
  assert.equal(result.manifest.files.length, 1);
  assert.ok(fs.existsSync(path.join(tmpOut, 'font-bake-manifest.json')));
  assert.ok(fs.existsSync(path.join(tmpOut, 'font-bake-results.json')));
  assert.ok(fs.existsSync(path.join(tmpOut, 'FONT-BAKE-REPORT.md')));
  const fbmOnDisk = fs.readFileSync(path.join(tmpOut, result.manifest.files[0].file));
  assert.equal(crypto.createHash('sha256').update(fbmOnDisk).digest('hex'), result.manifest.files[0].sha256);
  assert.equal(fs.readFileSync(path.join(tmpOut, 'FONT-BAKE-REPORT.md'), 'utf8').includes('\r'), false, 'report uses LF');
});

function lookupAdvanceInRuns(decoded, cp) {
  for (const r of decoded.advanceRuns) {
    if (cp >= r.startCp && cp <= r.endCp) return r.advance;
  }
  return undefined;
}

test('checked-in reports/font-bake artifacts exist, decode self-consistently, and match manifest sha256 and metricsRev/fontProfileHash', () => {
  const manifestPath = path.join(REPORT_DIR, 'font-bake-manifest.json');
  const reportPath = path.join(REPORT_DIR, 'FONT-BAKE-REPORT.md');
  const resultsPath = path.join(REPORT_DIR, 'font-bake-results.json');
  assert.ok(fs.existsSync(manifestPath), 'font-bake-manifest.json must exist');
  assert.ok(fs.existsSync(reportPath), 'FONT-BAKE-REPORT.md must exist');
  assert.ok(fs.existsSync(resultsPath), 'font-bake-results.json must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(manifest.schema, 'audit.font-bake/v1');
  assert.equal(manifest.format.magic, 'FBM1');
  assert.equal(manifest.format.version, 1);
  assert.ok(Array.isArray(manifest.files) && manifest.files.length >= 15, 'expected baked records across font stacks and sizes (12/14/16/18/24px)');
  assert.equal(manifest.totals.overallPass, true, 'committed bake manifest must report overall PASS');
  assert.equal(manifest.totals.allWidthPass, true);
  assert.equal(manifest.totals.allGenerationPass, true);

  const dirEntries = fs.readdirSync(REPORT_DIR).filter((f) => f.endsWith('.fbm1')).sort();
  assert.deepEqual(dirEntries, manifest.files.map((f) => f.file).sort(), 'every .fbm1 on disk is listed in manifest exactly once');

  const globalCps = new Set(manifest.charset.codePoints);
  assert.equal(globalCps.size, manifest.charset.codePointCount);

  for (const entry of manifest.files) {
    const abs = path.join(REPORT_DIR, entry.file);
    assert.equal(path.basename(entry.file), entry.file, 'file entry must be a plain relative filename');
    const rawBytes = fs.readFileSync(abs);
    const sha = crypto.createHash('sha256').update(rawBytes).digest('hex');
    assert.equal(sha, entry.sha256, `sha256 mismatch for ${entry.file}`);
    assert.equal(rawBytes.byteLength, entry.bytes, `byte length mismatch for ${entry.file}`);
    assert.equal(rawBytes[0], 0x46, 'binary starts with F magic');

    const decoded = decodeFontMetricsBinary(rawBytes);
    assert.equal(decoded.fontKeyId, entry.fontKeyId);
    assert.equal(decoded.fontFamily, entry.fontFamily);
    assert.equal(decoded.fontString, entry.fontString);
    assert.equal(decoded.fontSizePx, entry.fontSizePx);
    assert.equal(decoded.metricsRev, entry.metricsRev);
    assert.equal(decoded.fontProfileHash, entry.fontProfileHash);
    assert.equal(computeFontProfileHash(decoded.referenceProbes), entry.fontProfileHash);
    assert.equal(computeFontProfileHash(decodeFontMetricsBinary(rawBytes).referenceProbes), entry.fontProfileHash, 'second decode hash stable');
    assert.equal(decoded.referenceProbes.length, entry.referenceProbeCount);
    assert.equal(decoded.advanceRuns.length, entry.advanceRunCount);
    assert.equal(decoded.kernPairs.length, entry.kernPairCount);

    let sumAdv = 0;
    for (const r of decoded.advanceRuns) sumAdv += r.endCp - r.startCp + 1;
    assert.equal(sumAdv, entry.advanceCount);
    const excluded = decoded.metadata.excludedCodePoints || [];
    assert.equal(sumAdv + excluded.length, manifest.charset.candidateCodePointCount, 'selected advance runs + excluded codePoints = candidate charset');
    for (let cp = 0x20; cp <= 0x7e; cp += 1) assert.notEqual(lookupAdvanceInRuns(decoded, cp), undefined, `ASCII ${cp} is baked`);
    for (const cp of manifest.charset.han.codePoints) assert.notEqual(lookupAdvanceInRuns(decoded, cp), undefined, `game Han U+${cp.toString(16)} is baked`);

    const cache = createAdvanceCache(toAdvanceCacheOptions(decoded));
    for (const probe of decoded.referenceProbes) {
      if (Array.from(probe.probeString).length === 1) {
        const cp = probe.probeString.codePointAt(0);
        const tableAdv = lookupAdvanceInRuns(decoded, cp);
        if (tableAdv !== undefined) {
          assert.equal(cache.resolveBaseAdvance(entry.fontKeyId, cp), probe.advance, `probe ${probe.probeString} advance consistent with AdvanceCache`);
          assert.equal(tableAdv, probe.advance);
        } else {
          assert.equal(cache.resolveBaseAdvance(entry.fontKeyId, cp), undefined, `probe outside baked charset (${probe.probeString}) returns explicit miss`);
        }
      }
    }
  }

  const reportText = fs.readFileSync(reportPath, 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(reportText.includes('FONT-BAKE-REPORT'));
  assert.ok(reportText.includes('p50') && reportText.includes('p95') && reportText.includes('max'));
  assert.ok(reportText.includes(String(manifest.charset.codePointCount)));
  assert.ok(!fs.readFileSync(reportPath, 'utf8').includes('\r'), 'FONT-BAKE-REPORT.md written with LF only');
});
