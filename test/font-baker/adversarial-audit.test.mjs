import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  encodeFontMetricsBinary,
  decodeFontMetricsBinary,
  normalizeFontMetricsPackage,
} from '../../tools/font-baker/format-fbm.mjs';
import {
  parseCliArgs,
  runFontBake,
  runLocalReproducibilityChecks,
  buildFontBakeManifest,
  buildFontBakeTasks,
} from '../../tools/font-baker/run-font-bake.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';

function makePackage(overrides = {}) {
  const codePoints = [0x20, 0x41, 0x42, 0x56];
  return {
    style: {
      fontFamily: '"DejaVu Sans", sans-serif',
      fontSize: '16px',
      fontWeight: '400',
      fontStyle: 'normal',
      letterSpacing: '0px',
      fontKerning: 'normal',
      fontVariantNumeric: 'normal',
      fontFeatureSettings: 'normal',
    },
    fontSizePx: 16,
    unitsPerEm: 1000,
    metricsRev: 3,
    epoch: 2,
    revision: 4,
    referenceProbes: [
      { probeString: '0', advance: 9.5 },
      { probeString: 'W', advance: 14.5 },
    ],
    codePoints,
    advances: [4, 10, 10, 11],
    kernPairs: [[0x41, 0x56, -1]],
    fontMetrics: {
      ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 19,
      lineAscent: 15, lineBoxHeight: 19, xHeight: 8, chWidth: 9.5, spaceWidth: 4,
    },
    metadata: { source: 'adversarial-test' },
    ...overrides,
  };
}

function fnv1a32(bytes, from, to) {
  let hash = 0x811c9dc5;
  for (let i = from; i < to; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function patchAndRehash(source, mutator) {
  const copy = source.slice();
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  mutator(view, copy);
  view.setUint32(60, fnv1a32(copy, 72, view.getUint32(12, true)), true);
  return copy;
}

function sectionMap(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = {};
  for (let i = 0; i < 4; i += 1) {
    const e = 72 + i * 12;
    out[view.getUint32(e, true)] = {
      index: i,
      offset: view.getUint32(e + 4, true),
      length: view.getUint32(e + 8, true),
    };
  }
  return out;
}

function fakeRawResult(task, binary) {
  const decoded = decodeFontMetricsBinary(binary);
  return {
    id: task.id,
    fbmBase64: Buffer.from(binary).toString('base64'),
    fontProfileHash: decoded.fontProfileHash,
    advanceCount: decoded.advanceRuns.reduce((a, r) => a + (r.endCp - r.startCp + 1), 0),
    widthError: { count: 1, p50: 0, p95: 0, max: 0, pass: true },
    generationCheck: { twoDecodeHashStable: true, referenceProbeMutationChangesHash: true },
    targetWidthError: { count: 0, max: 0, worst: null },
    naiveAdvanceOnlyError: { count: 0, max: 0 },
    stressWidthError5000: { count: 0, p50: 0, p95: 0, max: 0 },
    letterSpacingProbe: { letterSpacingPx: 2, maxErrorPx: 0 },
    candidateCodePointCount: 3,
    excludedCodePoints: [],
    screeningRounds: 0,
    elapsedMs: 1,
  };
}

function fakeBinaryForTask(task) {
  return encodeFontMetricsBinary({
    style: task.style,
    fontFamily: task.fontFamily,
    fontString: task.fontString,
    fontSizePx: task.fontSizePx,
    metricsRev: 1,
    referenceProbes: [{ probeString: '0', advance: 10 }],
    codePoints: [32, 65, 86],
    advances: [4, 10, 11],
    kernPairs: [[65, 86, -1]],
    fontKerning: task.fontKerning,
  });
}

test('adversarial: decoder rejects overlapping section ranges instead of aliasing bytes between sections', () => {
  const bytes = encodeFontMetricsBinary(makePackage({ kernPairs: [[65, 86, -1]] }));
  const secs = sectionMap(bytes);
  const kernToAdv = patchAndRehash(bytes, (view) => {
    view.setUint32(72 + secs[4].index * 12 + 4, secs[3].offset, true);
  });
  assert.throws(() => decodeFontMetricsBinary(kernToAdv), /FBM1 decode error: overlapping section ranges/);

  const identical = patchAndRehash(bytes, (view) => {
    view.setUint32(72 + secs[2].index * 12 + 4, secs[3].offset, true);
    view.setUint32(72 + secs[2].index * 12 + 8, secs[3].length, true);
  });
  assert.throws(() => decodeFontMetricsBinary(identical), /FBM1 decode error:/);
});

test('adversarial: encoder rejects conflicting alias fields (style vs top-level) instead of baking self-contradictory fontKeyId', () => {
  const base = makePackage();
  const style = base.style;
  const wrongId = (computeFontMetricsId(style) ^ 0xff) >>> 0;

  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({ fontKeyId: wrongId, fontKey: 'bogus-key' })),
    /fontKeyId .* does not match computeFontMetricsId\(style\)/,
  );
  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({ fontKeyId: computeFontMetricsId(style), fontKey: 'bogus-key' })),
    /fontKey mismatch/,
  );
  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({ fontWeight: '700' })),
    /fontWeight .* conflicts with style\.fontWeight/,
  );
  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({ fontSizePx: 24 })),
    /fontSizePx .* conflicts with style\.fontSize/,
  );
  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({ letterSpacingCss: '0px', style: { ...style, letterSpacing: '2px' } })),
    /letterSpacingCss .* conflicts with style\.letterSpacing/,
  );

  const decoded = decodeFontMetricsBinary(encodeFontMetricsBinary(base));
  const tampered = { ...decoded, fontFamily: '"Noto Sans CJK SC", serif' };
  assert.throws(
    () => normalizeFontMetricsPackage(tampered),
    /fontKeyId .* does not match computeFontMetricsId\(style\)/,
  );
});

test('adversarial: encoder rejects zero-width kern pairs, unknown kern encodings, and oversized probe strings', () => {
  assert.throws(
    () => encodeFontMetricsBinary(makePackage({ kernPairs: [[65, 86, 0]] })),
    /zero kern adjust/,
  );
  assert.throws(
    () => encodeFontMetricsBinary(makePackage({ kernPairs: [[65, 66, 0.001]] }), { quantizeKern: true }),
    /zero kern adjust/,
  );
  assert.throws(
    () => encodeFontMetricsBinary(makePackage({ kernEncoding: 'i16-q9' })),
    /unsupported kernEncoding/,
  );
  assert.throws(
    () => encodeFontMetricsBinary(makePackage({ referenceProbes: [{ probeString: 'a'.repeat(70000), advance: 1 }] })),
    /probeString exceeds/,
  );
  assert.throws(
    () => encodeFontMetricsBinary(makePackage({ referenceProbes: [{ probeString: '', advance: 3 }] })),
    /probeString must be non-empty/,
  );
});

test('adversarial: decoder rejects zero-kern entries in both f32 and quantized modes (non-canonical listed zero)', () => {
  const f32Bytes = encodeFontMetricsBinary(makePackage({ kernPairs: [[65, 86, -1]] }));
  const f32Secs = sectionMap(f32Bytes);
  const zeroF32 = patchAndRehash(f32Bytes, (view) => {
    view.setFloat32(f32Secs[4].offset + 8, 0, true);
  });
  assert.throws(() => decodeFontMetricsBinary(zeroF32), /FBM1 decode error:.*zero kern adjust/);

  const quantBytes = encodeFontMetricsBinary(makePackage({ kernPairs: [[65, 86, -1]] }), { quantizeKern: true });
  const quantSecs = sectionMap(quantBytes);
  const zeroQuant = patchAndRehash(quantBytes, (view) => {
    view.setInt16(quantSecs[4].offset + 4, 0, true);
  });
  assert.throws(() => decodeFontMetricsBinary(zeroQuant), /FBM1 decode error:.*zero kern adjust/);
});

test('adversarial: semantically-equal weight/family aliases agree (bold=700, normal=400, quoting-only family difference)', () => {
  const base = makePackage();
  const style = base.style;

  const boldTop = normalizeFontMetricsPackage(makePackage({
    fontWeight: 'bold',
    style: { ...style, fontWeight: '700' },
  }));
  assert.equal(boldTop.fontKeyId, computeFontMetricsId({ ...style, fontWeight: '700' }));

  assert.doesNotThrow(() => normalizeFontMetricsPackage(makePackage({
    fontWeight: '700',
    style: { ...style, fontWeight: 'bold' },
  })));
  assert.doesNotThrow(() => normalizeFontMetricsPackage(makePackage({
    fontWeight: '400',
    style: { ...style, fontWeight: 'normal' },
  })));
  assert.doesNotThrow(() => normalizeFontMetricsPackage(makePackage({
    fontWeight: 'normal',
    style: { ...style, fontWeight: '400' },
  })));
  assert.doesNotThrow(() => normalizeFontMetricsPackage(makePackage({
    fontFamily: 'DejaVu Sans, sans-serif',
  })));
  assert.doesNotThrow(() => normalizeFontMetricsPackage(makePackage({
    fontFamily: "'DejaVu Sans',sans-serif",
  })));

  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({
      fontWeight: 'bold',
      style: { ...style, fontWeight: '400' },
    })),
    /fontWeight .* conflicts with style\.fontWeight/,
  );
  assert.throws(
    () => normalizeFontMetricsPackage(makePackage({
      fontFamily: 'DejaVu Sans, sans-serif',
      style: { ...style, fontFamily: '"Noto Sans", sans-serif' },
    })),
    /fontFamily .* conflicts with style\.fontFamily/,
  );
});

test('adversarial: decoder rejects non-canonical UTF-8 bytes in META strings instead of lossy U+FFFD replacement', () => {
  const bytes = encodeFontMetricsBinary(makePackage());
  const secs = sectionMap(bytes);
  const patched = patchAndRehash(bytes, (_view, raw) => {
    raw[secs[1].offset + 1] = 0xff;
  });
  assert.throws(() => decodeFontMetricsBinary(patched), /not canonical UTF-8/);
});

test('adversarial: CLI parsing is exact-match and numeric options reject non-finite values', () => {
  assert.throws(() => parseCliArgs(['--output', 'x']), /unknown CLI argument: --output/);
  assert.throws(() => parseCliArgs(['--outfoo', 'x']), /unknown CLI argument: --outfoo/);
  assert.throws(() => parseCliArgs(['--seed=abc']), /--seed must be a finite number/);
  assert.throws(() => parseCliArgs(['--sample-count', 'abc']), /--sample-count must be a finite number/);
  assert.throws(() => parseCliArgs(['--max-width-error', 'abc']), /--max-width-error must be a finite number/);
  assert.throws(() => parseCliArgs(['--sizes', 'abc']), /--sizes contains a non-numeric entry/);
  assert.throws(() => parseCliArgs(['--seed', '--out', 'x']), /missing value for --seed/);

  const ok = parseCliArgs(['--seed', '42', '--sizes', '12,16']);
  assert.equal(ok.seed, 42);
  assert.deepEqual(ok.fontSizes, [12, 16]);
});

test('adversarial: runFontBake rejects empty, missing, or duplicate browser results instead of reporting vacuous PASS', async (t) => {
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm163-adv-'));
    t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    return dir;
  };

  await assert.rejects(
    runFontBake({
      outDir: tmp(),
      fontFamilies: ['sans-serif'],
      fontSizes: [16],
      generatedAt: '2026-12-24',
      runInPage: async () => ({
        userAgent: 'probe', platform: 'test', devicePixelRatio: 1, hardwareConcurrency: 1,
        baseUrlUsed: 'http://127.0.0.1/', results: [],
      }),
    }),
    /expected 1 bake result\(s\), got 0/,
  );

  await assert.rejects(
    runFontBake({
      outDir: tmp(),
      fontFamilies: ['sans-serif'],
      fontSizes: [16, 18],
      generatedAt: '2026-12-24',
      runInPage: async (payload) => ({
        userAgent: 'probe', platform: 'test', devicePixelRatio: 1, hardwareConcurrency: 1,
        baseUrlUsed: 'http://127.0.0.1/',
        results: [fakeRawResult(payload.tasks[0], fakeBinaryForTask(payload.tasks[0]))],
      }),
    }),
    /expected 2 bake result\(s\), got 1/,
  );

  await assert.rejects(
    runFontBake({
      outDir: tmp(),
      fontFamilies: ['sans-serif'],
      fontSizes: [16],
      generatedAt: '2026-12-24',
      runInPage: async (payload) => {
        const task = payload.tasks[0];
        const raw = fakeRawResult(task, fakeBinaryForTask(task));
        return {
          userAgent: 'probe', platform: 'test', devicePixelRatio: 1, hardwareConcurrency: 1,
          baseUrlUsed: 'http://127.0.0.1/', results: [raw, { ...raw }],
        };
      },
    }),
    /expected 1 bake result\(s\), got 2/,
  );
});

test('adversarial: reproducibility check and manifest record the decoded binary truth (no vacuous determinism or raw overrides)', () => {
  const binary = encodeFontMetricsBinary(makePackage());
  const decoded = decodeFontMetricsBinary(binary);
  assert.throws(
    () => runLocalReproducibilityChecks({
      binary: (() => { const c = binary.slice(); c[100] ^= 0x40; return c; })(),
      decoded,
      raw: {
        fontProfileHash: decoded.fontProfileHash,
        widthError: { max: 0, pass: true },
        generationCheck: { twoDecodeHashStable: true, referenceProbeMutationChangesHash: true },
      },
    }),
    /FBM1 decode error:/,
  );
  const checks = runLocalReproducibilityChecks({
    binary,
    decoded,
    raw: {
      fontProfileHash: decoded.fontProfileHash,
      widthError: { max: 0, pass: true },
      generationCheck: { twoDecodeHashStable: true, referenceProbeMutationChangesHash: true },
    },
  });
  assert.equal(checks.binaryDeterministic, true, 'decode->re-encode of the same bytes is byte-identical');
  assert.equal(checks.pass, true);

  const manifest = buildFontBakeManifest([{
    id: 'x',
    fileName: 'x.fbm1',
    binary,
    decoded,
    raw: {
      advanceCount: 999,
      widthError: { max: 0, pass: true },
      advanceCacheWidthError: { max: 0 },
      targetWidthError: { count: 0, max: 0, worst: null },
      naiveAdvanceOnlyError: { max: 0 },
      stressWidthError5000: { p50: 0, p95: 0, max: 0 },
      letterSpacingProbe: {},
      candidateCodePointCount: 4,
      excludedCodePoints: [],
      screeningRounds: 0,
      generationCheck: {},
      elapsedMs: 1,
    },
    checks: { widthPass: true, generationPass: true, pass: true },
  }], {
    generatedAt: '2026-01-01',
    environment: { sshHost: 'h', os: 'os', userAgent: 'ua', platform: 'p', devicePixelRatio: 1 },
    charset: {
      candidateCodePointCount: 4, codePointCount: 4, nonHanBaseCount: 4,
      han: { totalUniqueHan: 0, maxHan: 0, selectedHanCount: 0, truncated: false, perGame: {}, gameCommits: {} },
    },
    sampling: { seed: 1, maxWidthErrorThresholdPx: 0.5 },
    metricsRevContract: { metricsRevInitial: 1 },
    summary: { allWidthPass: true, allGenerationPass: true, maxErrorAcrossAllRecordsPx: 0, maxP95AcrossAllRecordsPx: 0 },
  });
  assert.equal(manifest.files[0].advanceCount, 4);
  assert.equal(manifest.perRecordResults[0].advanceCount, 4);
  assert.equal(
    manifest.files[0].sha256,
    crypto.createHash('sha256').update(binary).digest('hex'),
  );

  const tasks = buildFontBakeTasks({ fontFamilies: ['sans-serif'], fontSizes: [16, 16] });
  assert.equal(tasks.length, 1, 'duplicate (family, size) tasks are deduplicated by bake identity');
});
