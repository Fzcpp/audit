/**
 * M1498: FontAsset (FAF1) advance/metrics provider in the assembly font engine.
 *
 * Locks the FontAsset metrics authority of createAssemblyFontEngine (sole metric
 * authority since M273):
 *   1. FAF1 stores advances/kerns/metrics in px at the baked `fontSizePx`
 *      (see src/air-font/font-asset.mjs header + bake-font-asset.mjs); a
 *      requested `sizePx` scales by `sizePx / asset.fontSizePx`, while the
 *      header `unitsPerEm` is reported verbatim. Descent is a positive
 *      magnitude like the shaper contract, so lineHeight = ascent + descent
 *      + lineGap (lineGap may be negative, matching the shaper).
 *   2. Raw FAF1 bytes, decoded objects and encode-shape objects (including
 *      unsorted sparse tables) all resolve identically.
 *   3. Missing glyphs never return a guessed width: the supplied FontAsset
 *      fallback chain is walked first, then FontAssetMissingAdvanceError names
 *      the code point and family. `strictFontAsset: false` is deleted (M273);
 *      coverage intervals exclude baked .notdef advances.
 *   4. Integration: measureText/layoutText widths equal the sum of scaled
 *      advances + scaled kerns within 1e-4; line height comes from the provider
 *      metrics (the 1.2em guess is deleted).
 *   5. M273: the legacy no-face deterministic fallback (0.5em advance / 1.2em
 *      line height) and explicit metricsProvider injection are deleted — an
 *      engine without FontAsset and without explicit shaper face metrics fails
 *      closed (FONT_ASSET_REQUIRED). An optional system-font baker check skips
 *      cleanly when no TTF is present (the synthetic codec tests never skip).
 *   6. Phase F F-1 assembly passthrough: `createAir1RuntimeAssembly` forwards
 *      `fontAsset`/`fontAssets`/`fontAssetFamily` verbatim to
 *      `createAssemblyFontEngine`, so the same FontAsset provider, missing-advance
 *      errors and fail-closed validation are reachable from the assembly layer.
 *      The removed `options.metricsProvider` / `options.strictFontAsset` fail
 *      closed at the assembly factory (`METRICS_PROVIDER_UNSUPPORTED` /
 *      `STRICT_FONT_ASSET_UNSUPPORTED`).
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  advanceForCodePoint,
  codePointInIntervals,
  decodeFontAsset,
  encodeFontAsset,
  kernForPair,
} from '../../src/air-font/font-asset.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import {
  FONT_ASSET_MISSING_ADVANCE_CODE,
  FontAssetMissingAdvanceError,
  createAssemblyFontEngine,
} from '../../src/air-assembly/font-engine.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { buildTestTtf, createFakePlatform } from './helpers.mjs';

const CORE_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreV5Bytes = new Uint8Array(readFileSync(CORE_V5_URL));
const coreV5Exports = new WebAssembly.Instance(new WebAssembly.Module(coreV5Bytes), {}).exports;
const EMPTY_RULES_BYTES = bakeCssTextsToPrecompiledTable([]).bytes;
let priorInlineProvider = null;

before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(
    createInlineCoreAdapter({ exports: coreV5Exports, memory: coreV5Exports.memory }),
  );
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

const FONT_SHAPER_WASM_URL = new URL(
  '../../crates/audit-core/dist/audit_core.wasm',
  import.meta.url,
);
const FAF1_FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.faf1',
  import.meta.url,
);

function closeTo(actual, expected, eps = 1e-9, message = '') {
  assert.ok(Number.isFinite(actual), `${message ? `${message}: ` : ''}expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message ? `${message}: ` : ''}expected ${expected} ± ${eps}, got ${actual}`,
  );
}

function captureMissingAdvance(fn, label) {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(
    thrown instanceof FontAssetMissingAdvanceError,
    `${label}: expected FontAssetMissingAdvanceError, got ${thrown ? `${thrown.name}: ${thrown.message}` : 'no error'}`,
  );
  assert.ok(thrown instanceof RangeError, `${label}: error must extend RangeError`);
  assert.equal(thrown.code, FONT_ASSET_MISSING_ADVANCE_CODE, `${label}: structured code`);
  assert.equal(thrown.errorCode, FONT_ASSET_MISSING_ADVANCE_CODE, `${label}: structured errorCode`);
  return thrown;
}

// Fixtures are FAF1 v2 units-shaped encode inputs (M159 default; no explicit version
// needed because the units fields make the shape unambiguous).
// unitsPerEm 1000 / fontSizePx 1000 => design units numerically equal baked px;
// at sizePx 20 the scale is 20 / 1000 = 0.02.
function simpleAsset() {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x4e2d, 0x6700, 0x1f600],
    advancesUnits: [250, 620, 640, 700, 1000, 1000, 950],
    kernPairsUnits: [
      [0x41, 0x56, -40],
      [0x56, 0x41, -30],
    ],
    coverageIntervals: [
      { start: 0x20, end: 0x7e },
      { start: 0x4e00, end: 0x9fff },
      { start: 0x1f600, end: 0x1f600 },
    ],
  };
}

// unitsPerEm 2048 differs from fontSizePx 16 on purpose: proves scaling uses
// fontSizePx and the header unitsPerEm reaches getMetrics verbatim. Units are
// px * 2048 / 16, which round-trips the exact px values below.
function unitsAsset() {
  return {
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascenderUnits: 1728,
    descenderUnits: 448,
    lineGapUnits: 64,
    xHeightUnits: 928,
    faceIndex: 3,
    fontHash: 0x5eedf00d,
    // Intentionally unsorted: the engine must canonicalize through the codec.
    codePoints: [0x6700, 0x41, 0x56, 0x1f600],
    advancesUnits: [4096, 1024, 1216, 3904],
    kernPairsUnits: [[0x41, 0x56, -160]],
    coverageIntervals: [
      { start: 0x41, end: 0x56 },
      { start: 0x6600, end: 0x67ff },
      { start: 0x1f600, end: 0x1f600 },
    ],
  };
}

function partialCoverageAsset() {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x13572468,
    codePoints: [0x41, 0x42],
    advancesUnits: [600, 600],
    kernPairsUnits: [[0x41, 0x42, -50]],
    // 0x42 carries a baked advance entry but is excluded from coverage (a
    // baked .notdef-like advance); it must be treated as missing, never used.
    coverageIntervals: [{ start: 0x41, end: 0x41 }],
  };
}

function latinFallbackAsset() {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    faceIndex: 0,
    fontHash: 0x11111111,
    codePoints: [0x20, 0x41, 0x56],
    advancesUnits: [250, 620, 700],
    kernPairsUnits: [[0x41, 0x56, -40]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  };
}

function cjkFallbackAsset() {
  return {
    unitsPerEm: 2048,
    fontSizePx: 1000,
    // px * 2048 / 1000; each value decodes back to the exact px metrics below.
    ascenderUnits: 1679.36,
    descenderUnits: 368.64,
    lineGapUnits: 40.96,
    faceIndex: 1,
    fontHash: 0x22222222,
    codePoints: [0x6700, 0x1f600],
    advancesUnits: [2048, 1945.6],
    kernPairsUnits: [[0x6700, 0x1f600, -122.88]],
    coverageIntervals: [
      { start: 0x6700, end: 0x6700 },
      { start: 0x1f600, end: 0x1f600 },
    ],
  };
}

function createStubShaper() {
  return {
    openFace() {
      return {};
    },
    getAdvance() {
      return 7;
    },
    getKern() {
      return 1.5;
    },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 16, descent: 4, lineGap: 0 };
    },
  };
}

const SIMPLE_BYTES = encodeFontAsset(simpleAsset());
const PARTIAL_BYTES = encodeFontAsset(partialCoverageAsset());
const LATIN_BYTES = encodeFontAsset(latinFallbackAsset());
const CJK_BYTES = encodeFontAsset(cjkFallbackAsset());

test('M1498 raw FAF1 bytes: exact scaled advances, kern deltas and real metrics (no shaper needed)', () => {
  const engine = createAssemblyFontEngine({ fontAsset: SIMPLE_BYTES, fontFamily: 'TestSans' });
  try {
    assert.equal(engine.shaper, null, 'FontAsset mode needs no wasm shaper');
    assert.equal(engine.faceOpened, false);
    assert.equal(engine.fontAssetBacked, true);
    assert.equal(engine.metricsProvider.fontAssetBacked, true);
    assert.equal(engine.getStats().metricsSource, 'font-asset');
    assert.equal(engine.getStats().fontAssetCount, 1);
    assert.deepEqual(engine.getStats().fontAssetFamilies, [null]);

    const face = { family: 'TestSans', sizePx: 20 };
    const provider = engine.metricsProvider;

    // sizePx / asset.fontSizePx = 20 / 1000 = 0.02; 620 * 0.02 === 12.4 exactly.
    assert.equal(provider.getAdvance(face, 0x41), 620 * (20 / 1000));
    assert.equal(provider.getAdvance(face, 0x41), 12.4);
    assert.equal(provider.getAdvance(face, 'A'), 12.4, 'string code point input matches numeric');
    assert.equal(provider.getAdvance(face, 0x42), 640 * (20 / 1000));
    assert.equal(provider.getAdvance(face, 0x20), 5);
    assert.equal(provider.getAdvance(face, 0x4e2d), 20, 'CJK 1000 units at 1000px baked = 20px at 20px');
    assert.equal(provider.getAdvance(face, 0x6700), 20);
    assert.equal(provider.getAdvance(face, 0x1f600), 19, 'astral emoji 950 units -> 19px');
    assert.notEqual(provider.getAdvance(face, 0x1f600), 20 * 0.5, 'never the 0.5em guess');

    // Scale with a different requested size: 40 / 1000 = 0.04.
    const bigFace = { family: 'TestSans', sizePx: 40 };
    closeTo(provider.getAdvance(bigFace, 0x41), 24.8, 1e-9, 'A at 40px');
    assert.equal(provider.getAdvance(bigFace, 0x1f600), 38);
    assert.equal(provider.getAdvance(bigFace, 0x4e2d), 40);

    // Kern deltas scale identically; numeric and string pairs agree; absent pairs are 0.
    assert.equal(provider.getKern(face, 0x41, 0x56), -40 * (20 / 1000));
    assert.equal(provider.getKern(face, 0x41, 0x56), -0.8);
    assert.equal(provider.getKern(face, 'A', 'V'), -0.8);
    assert.equal(provider.getKern(face, 0x56, 0x41), -0.6);
    assert.equal(provider.getKern(face, 0x41, 0x42), 0);
    assert.equal(provider.getKern(face, 0x41, 0x1f600), 0);
    assert.equal(provider.getKern(bigFace, 0x41, 0x56), -1.6);

    // Real metrics from the asset header, scaled by sizePx / fontSizePx.
    const metrics = provider.getMetrics(face);
    assert.equal(metrics.unitsPerEm, 1000);
    assert.equal(metrics.sizePx, 20);
    assert.equal(metrics.fontSizePx, 20);
    closeTo(metrics.ascentPx, 16, 1e-12, 'ascentPx');
    closeTo(metrics.descentPx, 4, 1e-12, 'descentPx');
    closeTo(metrics.lineGapPx, 0.8, 1e-12, 'lineGapPx');
    closeTo(metrics.lineHeightPx, 20.8, 1e-12, 'lineHeightPx = ascent + descent + lineGap');
    closeTo(metrics.ascent, 16, 1e-12, 'ascent matches shaper px convention');
    closeTo(metrics.descent, 4, 1e-12, 'descent is positive magnitude');
    closeTo(metrics.lineGap, 0.8, 1e-12, 'lineGap matches shaper px convention');
    assert.equal(metrics.ascenderPx, metrics.ascentPx);
    assert.equal(metrics.descenderPx, metrics.descentPx);
    assert.equal(metrics.descenderPxSigned, -4);
    assert.equal(metrics.xHeight, 10);
    assert.equal(metrics.fontHash, 0x0badf00d);
    assert.equal(metrics.faceIndex, 0);
    assert.equal(metrics.family, 'TestSans');
    assert.equal(metrics.source, 'font-asset');
    assert.equal(metrics.ascenderUnits, 800);
    assert.equal(metrics.descenderUnits, -200);
    assert.equal(metrics.lineGapUnits, 40);

    // Per-code-point resolution carries the asset family/fontId.
    assert.deepEqual(provider.getAdvanceForCodePoint(face, 0x1f600), {
      codePoint: 0x1f600,
      advance: 19,
      face: 'TestSans',
      fontId: 'TestSans|400|normal|0',
      covered: true,
      fontAsset: true,
    });
    assert.deepEqual(provider.resolveForCodePoint(face, 0x41), {
      codePoint: 0x41,
      face: 'TestSans',
      fontId: 'TestSans|400|normal|0',
      covered: true,
      fontAsset: true,
    });
    assert.equal(provider.getFontId(face, 0x41), 'TestSans|400|normal|0');
  } finally {
    engine.dispose();
  }
});

test('M1498 measureText/layoutText integration: widths equal scaled advances + kerns, height uses real FontAsset line height', () => {
  const engine = createAssemblyFontEngine({ fontAsset: SIMPLE_BYTES, fontFamily: 'TestSans' });
  try {
    const style = { family: 'TestSans', sizePx: 20, whiteSpace: 'nowrap' };
    const measured = engine.measureText('AV', style);
    closeTo(measured.width, 620 * 0.02 + 700 * 0.02 + (-40) * 0.02, 1e-9, 'measureText AV width');
    closeTo(measured.width, 25.6, 1e-9);
    closeTo(measured.height, 20.8, 1e-9, 'FontAsset real line height replaces the 1.2em guess');
    assert.notEqual(measured.height, 24, 'must not use the legacy 1.2em guess in FontAsset mode');
    assert.equal(measured.lines.length, 1);
    closeTo(measured.lines[0].w, 25.6, 1e-9);
    closeTo(measured.lines[0].h, 20.8, 1e-9);

    const emojiMeasured = engine.measureText('A\u{1F600}', style);
    closeTo(emojiMeasured.width, 12.4 + 19, 1e-9, 'astral emoji advance in measureText');

    const laid = engine.layoutText({
      text: 'AV',
      font: { family: 'TestSans', sizePx: 20 },
      whiteSpace: 'nowrap',
    });
    closeTo(laid.width, 25.6, 1e-9, 'layoutText AV width');
    closeTo(laid.height, 20.8, 1e-9, 'layoutText height');
    closeTo(laid.lineHeightPx, 20.8, 1e-9);
    assert.equal(laid.lines.length, 1);
    closeTo(laid.lines[0].height, 20.8, 1e-9);
    closeTo(laid.lines[0].width, 25.6, 1e-9);
    assert.deepEqual(laid.lines[0].glyphs.map((g) => g.codePoint), [0x41, 0x56]);
    closeTo(laid.lines[0].glyphs[0].advancePx, 12.4, 1e-9);
    closeTo(laid.lines[0].glyphs[1].advancePx, 14 - 0.8, 1e-9);
    assert.deepEqual(laid.lines[0].glyphs.map((g) => g.fontId), ['TestSans|400|normal|0', 'TestSans|400|normal|0']);

    // Explicit style line-height still wins over the FontAsset natural line height.
    assert.equal(engine.measureText('AV', { ...style, lineHeight: 24 }).height, 24);
    assert.equal(engine.measureText('AV', { ...style, lineHeightPx: 22 }).height, 22);
  } finally {
    engine.dispose();
  }
});

test('M1498 units: 2048 unitsPerEm header is respected while scaling uses baked fontSizePx (bytes, decoded and encode-shape objects agree)', () => {
  const source = unitsAsset();
  const decodedObject = decodeFontAsset(encodeFontAsset(source));
  const engines = [
    { label: 'raw bytes', options: { fontAsset: encodeFontAsset(source), fontFamily: 'UnitsFace' } },
    { label: 'pre-decoded object', options: { fontAsset: decodedObject, fontFamily: 'UnitsFace' } },
    { label: 'unsorted encode-shape object', options: { fontAsset: source, fontFamily: 'UnitsFace' } },
    { label: 'descriptor', options: { fontAsset: { family: 'UnitsFace', asset: encodeFontAsset(source) } } },
  ];
  for (const { label, options } of engines) {
    const engine = createAssemblyFontEngine(options);
    try {
      const face = { family: 'UnitsFace', sizePx: 32 }; // 32 / 16 = 2
      const provider = engine.metricsProvider;
      assert.equal(provider.getAdvance(face, 0x41), 16, `${label}: A = 8px * 2`);
      assert.equal(provider.getAdvance(face, 0x56), 19, `${label}: V = 9.5px * 2`);
      assert.equal(provider.getAdvance(face, 0x6700), 64, `${label}: CJK = 32px * 2`);
      assert.equal(provider.getAdvance(face, 0x1f600), 61, `${label}: emoji = 30.5px * 2`);
      assert.equal(provider.getKern(face, 0x41, 0x56), -2.5, `${label}: kern -1.25px * 2`);
      assert.equal(provider.getKern(face, 0x56, 0x41), 0);

      const metrics = provider.getMetrics(face);
      assert.equal(metrics.unitsPerEm, 2048, `${label}: header unitsPerEm reported verbatim (not fake 1000)`);
      assert.equal(metrics.ascentPx, 27);
      assert.equal(metrics.descentPx, 7);
      assert.equal(metrics.lineGapPx, 1);
      assert.equal(metrics.lineHeightPx, 35);
      assert.equal(metrics.ascent, 27);
      assert.equal(metrics.descent, 7);
      assert.equal(metrics.lineGap, 1);
      assert.equal(metrics.descenderPxSigned, -7);
      assert.equal(metrics.xHeight, 14.5);
      assert.equal(metrics.faceIndex, 3);
      assert.equal(metrics.fontHash, 0x5eedf00d);
      assert.equal(metrics.sizePx, 32);
      assert.equal(metrics.family, 'UnitsFace');
      assert.equal(metrics.ascenderUnits, 1728);
      assert.equal(metrics.descenderUnits, -448);
      assert.equal(metrics.lineGapUnits, 64);

      const measured = engine.measureText('AV', { family: 'UnitsFace', sizePx: 32, whiteSpace: 'nowrap' });
      assert.equal(measured.width, 32.5, `${label}: 16 + 19 - 2.5`);
      assert.equal(measured.height, 35);

      // Same asset at its baked size (scale 1) returns the stored values directly.
      const bakedFace = { family: 'UnitsFace', sizePx: 16 };
      assert.equal(provider.getAdvance(bakedFace, 0x41), 8);
      assert.equal(provider.getAdvance(bakedFace, 0x1f600), 30.5);
      assert.equal(provider.getKern(bakedFace, 0x41, 0x56), -1.25);
    } finally {
      engine.dispose();
    }
  }
});

test('M1498 missing glyphs throw structured FontAssetMissingAdvanceError (never 0.5em); coverage excludes stale advance entries', () => {
  const engine = createAssemblyFontEngine({ fontAsset: PARTIAL_BYTES, fontFamily: 'Partial' });
  try {
    const face = { family: 'Partial', sizePx: 20 };
    const provider = engine.metricsProvider;
    assert.equal(provider.getAdvance(face, 0x41), 12, 'covered code point resolves real advance');
    assert.equal(provider.getKern(face, 0x41, 0x41), 0, 'covered pair without a kern entry is 0');

    const errB = captureMissingAdvance(() => provider.getAdvance(face, 0x42), 'advance B excluded by coverage');
    assert.equal(errB.codePoint, 0x42);
    assert.equal(errB.codePointHex, 'U+42');
    assert.equal(errB.family, 'Partial');
    assert.match(errB.message, /U\+42/);
    assert.match(errB.message, /Partial/);
    assert.deepEqual(errB.checkedAssetFamilies, ['Partial']);
    assert.equal(errB.details.codePoint, 0x42);

    const errMissing = captureMissingAdvance(() => provider.getAdvance(face, 0x9999), 'absent code point');
    assert.equal(errMissing.codePoint, 0x9999);
    assert.equal(errMissing.codePointHex, 'U+9999');
    assert.equal(errMissing.family, 'Partial');
    assert.match(errMissing.message, /U\+9999/);
    assert.match(errMissing.message, /39321/);
    assert.match(errMissing.message, /"Partial"/);

    // measureText propagates the structured error instead of guessing 0.5em.
    captureMissingAdvance(
      () => engine.measureText('AB', { family: 'Partial', sizePx: 20, whiteSpace: 'nowrap' }),
      'measureText with covered A + excluded B',
    );
    captureMissingAdvance(
      () => engine.measureText('A\u9999', { family: 'Partial', sizePx: 20, whiteSpace: 'nowrap' }),
      'measureText with absent code point',
    );
    captureMissingAdvance(
      () => engine.layoutText({ text: 'B', font: { family: 'Partial', sizePx: 20 } }),
      'layoutText with excluded B',
    );

    // Kern resolution fails closed on an uncovered pair member.
    const errRight = captureMissingAdvance(() => provider.getKern(face, 0x41, 0x42), 'kern right uncovered');
    assert.equal(errRight.codePoint, 0x42);
    const errLeft = captureMissingAdvance(() => provider.getKern(face, 0x9999, 0x41), 'kern left uncovered');
    assert.equal(errLeft.codePoint, 0x9999);

    // Invalid code point input fails closed with the structured error too.
    const errInvalid = captureMissingAdvance(() => provider.getAdvance(face, -1), 'invalid code point');
    assert.equal(errInvalid.codePoint, null);
    assert.equal(errInvalid.rawCodePoint, -1);
    assert.equal(errInvalid.family, 'Partial');
    assert.match(errInvalid.message, /invalid code point/);
    captureMissingAdvance(() => provider.getFontId(face, 0x42), 'getFontId excluded B');
    captureMissingAdvance(() => provider.getAdvanceForCodePoint(face, 0x42), 'getAdvanceForCodePoint excluded B');
    captureMissingAdvance(() => provider.resolveForCodePoint(face, 0x42), 'resolveForCodePoint excluded B');
  } finally {
    engine.dispose();
  }

  // strictFontAsset:false without any real shaper face still never returns 0.5em.
  const relaxedNoShaper = createAssemblyFontEngine({
    fontAsset: PARTIAL_BYTES,
    fontFamily: 'Partial',
    strictFontAsset: false,
  });
  try {
    const errRelaxed = captureMissingAdvance(
      () => relaxedNoShaper.metricsProvider.getAdvance({ family: 'Partial', sizePx: 20 }, 0x42),
      'strict=false without shaper face',
    );
    assert.equal(errRelaxed.codePoint, 0x42);
  } finally {
    relaxedNoShaper.dispose();
  }
});

test('M1498 fallback chain: primary miss resolves a real advance from options.fontAssets (map/array/Map/descriptor), all-miss throws', () => {
  const engine = createAssemblyFontEngine({
    fontAsset: LATIN_BYTES,
    fontFamily: 'LatinAsset',
    fontAssets: { CjkAsset: CJK_BYTES },
  });
  try {
    const latinFace = { family: 'LatinAsset', sizePx: 20 };
    const provider = engine.metricsProvider;
    assert.equal(provider.getAdvance(latinFace, 0x41), 12.4, 'primary LatinAsset advance');
    assert.equal(provider.getAdvance(latinFace, 0x6700), 20, 'fallback CjkAsset advance (never 0.5em)');
    assert.equal(provider.getAdvance(latinFace, 0x1f600), 19);
    assert.notEqual(provider.getAdvance(latinFace, 0x6700), 10);

    const cjkFace = { family: 'CjkAsset', sizePx: 20 };
    assert.equal(provider.getAdvance(cjkFace, 0x6700), 20);
    const cjkMetrics = provider.getMetrics(cjkFace);
    assert.equal(cjkMetrics.unitsPerEm, 2048, 'family-scoped asset header unitsPerEm');
    assert.equal(cjkMetrics.family, 'CjkAsset');
    assert.equal(cjkMetrics.fontHash, 0x22222222);
    assert.equal(cjkMetrics.faceIndex, 1);
    closeTo(cjkMetrics.ascentPx, 16.4, 1e-12);
    closeTo(cjkMetrics.descentPx, 3.6, 1e-12);
    closeTo(cjkMetrics.lineGapPx, 0.4, 1e-12);
    closeTo(cjkMetrics.lineHeightPx, 20.4, 1e-12);

    const latinMetrics = provider.getMetrics(latinFace);
    assert.equal(latinMetrics.unitsPerEm, 1000);
    assert.equal(latinMetrics.family, 'LatinAsset');
    closeTo(latinMetrics.lineHeightPx, 20.8, 1e-12);

    const resolved = provider.getAdvanceForCodePoint(latinFace, 0x6700);
    assert.deepEqual(resolved, {
      codePoint: 0x6700,
      advance: 20,
      face: 'CjkAsset',
      fontId: 'CjkAsset|400|normal|1',
      covered: true,
      fontAsset: true,
    });

    // Same-asset pair uses that asset's scaled kern; cross-asset pair kerns by 0.
    assert.equal(provider.getKern(latinFace, 0x41, 0x56), -0.8);
    assert.equal(provider.getKern(latinFace, 0x41, 0x6700), 0, 'cross-asset pair has no kern');
    assert.equal(provider.getKern(latinFace, 0x6700, 0x1f600), -1.2, 'CjkAsset internal pair kern');
    assert.equal(provider.getKern(latinFace, 0x1f600, 0x6700), 0);

    // Mixed-script integration: A (Latin 12.4) + 最 (CJK 20) + V (Latin 14), cross-asset kern 0.
    const laid = engine.layoutText({
      text: 'A\u6700V',
      font: { family: 'LatinAsset', sizePx: 20 },
      whiteSpace: 'nowrap',
    });
    closeTo(laid.width, 12.4 + 20 + 14, 1e-9, 'mixed-script layout width');
    closeTo(laid.height, 20.8, 1e-9, 'primary FontAsset line height');
    assert.deepEqual(laid.lines[0].glyphs.map((g) => g.fontId), [
      'LatinAsset|400|normal|0',
      'CjkAsset|400|normal|1',
      'LatinAsset|400|normal|0',
    ]);
    assert.deepEqual(laid.runs.map((run) => run.text), ['A', '\u6700', 'V']);
    const measured = engine.measureText('A\u6700V', { family: 'LatinAsset', sizePx: 20, whiteSpace: 'nowrap' });
    closeTo(measured.width, 46.4, 1e-9);
    closeTo(measured.height, 20.8, 1e-9);

    // All supplied assets lack U+9999 => structured error lists both checked assets.
    const err = captureMissingAdvance(() => provider.getAdvance(latinFace, 0x9999), 'all assets miss');
    assert.equal(err.codePoint, 0x9999);
    assert.equal(err.family, 'LatinAsset');
    assert.deepEqual(err.checkedAssetFamilies, ['LatinAsset', 'CjkAsset']);
    assert.match(err.message, /LatinAsset, CjkAsset/);
  } finally {
    engine.dispose();
  }

  // Array form: declaration order defines the fallback chain.
  const arrayEngine = createAssemblyFontEngine({
    fontAsset: LATIN_BYTES,
    fontFamily: 'LatinAsset',
    fontAssets: [CJK_BYTES],
  });
  try {
    assert.equal(arrayEngine.metricsProvider.getAdvance({ family: 'LatinAsset', sizePx: 20 }, 0x6700), 20);
    const err = captureMissingAdvance(
      () => arrayEngine.metricsProvider.getAdvance({ family: 'LatinAsset', sizePx: 20 }, 0x9999),
      'array all miss',
    );
    assert.deepEqual(err.checkedAssetFamilies, ['LatinAsset', 'options.fontAssets[0]']);
  } finally {
    arrayEngine.dispose();
  }

  // Map form and descriptor form behave identically.
  const mapEngine = createAssemblyFontEngine({
    fontAsset: LATIN_BYTES,
    fontAssets: new Map([['CjkAsset', CJK_BYTES]]),
  });
  try {
    assert.equal(mapEngine.metricsProvider.getMetrics({ family: 'CjkAsset', sizePx: 20 }).unitsPerEm, 2048);
    assert.equal(mapEngine.metricsProvider.getAdvance({ family: 'LatinFamily', sizePx: 20 }, 0x6700), 20);
  } finally {
    mapEngine.dispose();
  }
  const descriptorEngine = createAssemblyFontEngine({
    fontAsset: LATIN_BYTES,
    fontAssets: [{ family: 'CjkAsset', asset: CJK_BYTES }],
  });
  try {
    assert.equal(descriptorEngine.metricsProvider.getAdvance({ family: 'CjkAsset', sizePx: 20 }, 0x6700), 20);
    assert.equal(descriptorEngine.metricsProvider.getMetrics({ family: 'CjkAsset', sizePx: 20 }).unitsPerEm, 2048);
  } finally {
    descriptorEngine.dispose();
  }
});

test('M273 strictFontAsset: false is deleted; uncovered glyphs fail closed even with an open shaper face', () => {
  const relaxed = createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    fontFamily: 'TestSans',
    fontAsset: SIMPLE_BYTES,
    strictFontAsset: false,
  });
  try {
    const face = { family: 'TestSans', sizePx: 20 };
    const provider = relaxed.metricsProvider;
    assert.equal(relaxed.faceOpened, true);
    assert.equal(relaxed.fontAssetBacked, true);
    assert.equal(relaxed.getStats().metricsSource, 'font-asset');
    assert.equal(provider.getAdvance(face, 0x41), 12.4, 'covered glyph stays FontAsset truth');
    // The old relaxed mode delegated uncovered glyphs to shaper metrics (7 / kern 1.5).
    // M273 deletes that escape hatch: missing coverage throws FontAssetMissingAdvanceError.
    const errAdvance = captureMissingAdvance(
      () => provider.getAdvance(face, 0x9999),
      'strict=false with open shaper face still fails closed on uncovered advance',
    );
    assert.equal(errAdvance.codePoint, 0x9999);
    const errKern = captureMissingAdvance(
      () => provider.getKern(face, 0x41, 0x9999),
      'strict=false with open shaper face still fails closed on uncovered kern',
    );
    assert.equal(errKern.codePoint, 0x9999);
    captureMissingAdvance(
      () => provider.getAdvanceForCodePoint(face, 0x9999),
      'strict=false: getAdvanceForCodePoint fails closed',
    );
    captureMissingAdvance(
      () => relaxed.measureText('A香', { family: 'TestSans', sizePx: 20, whiteSpace: 'nowrap' }),
      'strict=false: measureText propagates the missing-advance error',
    );
  } finally {
    relaxed.dispose();
  }

  // Default strict (FontAsset supplied, strictFontAsset omitted) throws despite the open shaper face.
  const strictEngine = createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    fontFamily: 'TestSans',
    fontAsset: SIMPLE_BYTES,
  });
  try {
    const err = captureMissingAdvance(
      () => strictEngine.metricsProvider.getAdvance({ family: 'TestSans', sizePx: 20 }, 0x9999),
      'default strict mode with open shaper',
    );
    assert.equal(err.codePoint, 0x9999);
    assert.equal(err.family, 'TestSans');
  } finally {
    strictEngine.dispose();
  }
});

test('M273 explicit options.metricsProvider injection is rejected (FontAsset is the only metric authority)', () => {
  const customProvider = {
    hasKerning: false,
    getAdvance() {
      return 7;
    },
    getKern() {
      return 0;
    },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 10, descent: 2, lineGap: 0 };
    },
  };
  for (const options of [
    { metricsProvider: customProvider, fontAsset: SIMPLE_BYTES },
    { metricsProvider: customProvider },
  ]) {
    assert.throws(
      () => createAssemblyFontEngine(options),
      (err) => err && err.name === 'AirAssemblyError'
        && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
        && err.details && err.details.reason === 'METRICS_PROVIDER_UNSUPPORTED'
        && /metricsProvider is no longer supported/.test(err.message),
      'explicit JS metricsProvider override fails closed',
    );
  }
});

test('M273 no-FontAsset engine without shaper face metrics fails closed (0.5em/1.2em legacy fallback deleted)', () => {
  const legacy = createAssemblyFontEngine({ shaper: createStubShaper() });
  try {
    assert.equal(legacy.fontAssetBacked, false);
    assert.equal(legacy.faceOpened, false);
    assert.equal(legacy.getStats().metricsSource, 'missing-font-asset');
    assert.equal(legacy.getStats().fontAssetCount, 0);
    assert.deepEqual(legacy.getStats().fontAssetFamilies, []);

    const expectMissing = (fn, label) => {
      let thrown = null;
      try {
        fn();
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown, `${label}: expected an error`);
      assert.equal(thrown.name, 'AirAssemblyError', `${label}: error type`);
      assert.equal(thrown.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `${label}: code`);
      assert.equal(thrown.details && thrown.details.reason, 'FONT_ASSET_REQUIRED', `${label}: reason`);
    };
    const face = { family: 'Any', sizePx: 20 };
    expectMissing(() => legacy.metricsProvider.getAdvance(face, 0x41), 'getAdvance without FontAsset');
    expectMissing(() => legacy.metricsProvider.getKern(face, 0x41, 0x56), 'getKern without FontAsset');
    expectMissing(() => legacy.metricsProvider.getMetrics(face), 'getMetrics without FontAsset');
    expectMissing(() => legacy.metricsProvider.getAdvanceForCodePoint(face, 0x41), 'getAdvanceForCodePoint without FontAsset');
    expectMissing(() => legacy.metricsProvider.resolveForCodePoint(face, 0x41), 'resolveForCodePoint without FontAsset');
    expectMissing(() => legacy.metricsProvider.getFontId(face, 0x41), 'getFontId without FontAsset');
    expectMissing(() => legacy.measureText('abc', { fontSize: 20, whiteSpace: 'nowrap' }), 'measureText without FontAsset');
    expectMissing(() => legacy.layoutText({ text: 'abc', font: { sizePx: 20 } }), 'layoutText without FontAsset');
  } finally {
    legacy.dispose();
  }

  assert.throws(
    () => createAssemblyFontEngine({}),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED
      && /options\.shaperExports|options\.shaper/.test(err.message),
    'without FontAsset/shaper the engine still fails closed with SHAPER_REQUIRED',
  );
  // Legacy standalone shaper wasm option is ignored: it never supplies a shaper source.
  assert.throws(
    () => createAssemblyFontEngine({ shaperWasmBytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d]) }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
    'legacy shaper wasm option is ignored and still fails closed with SHAPER_REQUIRED',
  );
});

test('M1498 real shaper wasm + TTF fixture: baked metrics/advances/kern drive layout; shaper mode uses provider metrics', () => {
  const wasmBytes = new Uint8Array(readFileSync(FONT_SHAPER_WASM_URL));
  const ttf = buildTestTtf(); // A=600, V=620, U+4E00=1000 units; kern (A,V) -50; ascent 800 / descent -200
  const shaper = createFontShaper({ wasmBytes });
  try {
    const face = shaper.openFace(ttf, { family: 'TestSans', fontSizePx: 20, faceIndex: 0 });
    const m = shaper.getMetrics(face);
    const codePoints = [65, 86, 0x4e00];
    const advances = Array.from(shaper.getAdvances(face, codePoints), (v) => Math.fround(Number(v)));
    const kernAV = Math.fround(Number(shaper.getKern(face, 65, 86)));
    closeTo(kernAV, -1, 1e-6, 'fixture kern A,V = -50 units * 20/1000');
    // The shaper reports px at the bake size; FAF1 v2 stores font units.
    const fontSizePx = 20;
    const pxToUnits = (valuePx) => {
      const units = Math.fround((Math.fround(valuePx) * m.unitsPerEm) / fontSizePx);
      return units === 0 ? 0 : units;
    };

    const bytes = encodeFontAsset({
      unitsPerEm: m.unitsPerEm,
      fontSizePx,
      ascenderUnits: pxToUnits(m.ascent),
      descenderUnits: pxToUnits(m.descent),
      lineGapUnits: pxToUnits(m.lineGap),
      xHeightUnits: null,
      faceIndex: 0,
      fontHash: m.fontHash !== undefined ? m.fontHash : 0,
      codePoints,
      advancesUnits: advances.map(pxToUnits),
      kernPairsUnits: [[65, 86, pxToUnits(kernAV)]],
      coverageIntervals: [
        { start: 65, end: 65 },
        { start: 86, end: 86 },
        { start: 0x4e00, end: 0x4e00 },
      ],
    });

    const engine = createAssemblyFontEngine({ fontAsset: bytes, fontFamily: 'TestSans' });
    try {
      const f20 = { family: 'TestSans', sizePx: 20 };
      const metrics = engine.metricsProvider.getMetrics(f20);
      assert.equal(metrics.unitsPerEm, 1000);
      closeTo(metrics.ascentPx, 16, 1e-6);
      closeTo(metrics.descentPx, 4, 1e-6);
      closeTo(metrics.lineGapPx, 0, 1e-6);
      closeTo(metrics.lineHeightPx, 20, 1e-6);

      closeTo(engine.metricsProvider.getAdvance(f20, 65), 12, 1e-6);
      closeTo(engine.metricsProvider.getAdvance(f20, 86), 12.4, 1e-6);
      closeTo(engine.metricsProvider.getAdvance(f20, 0x4e00), 20, 1e-6);
      closeTo(engine.metricsProvider.getKern(f20, 65, 86), -1, 1e-6);

      const measured = engine.measureText('AV', { family: 'TestSans', sizePx: 20, whiteSpace: 'nowrap' });
      closeTo(measured.width, 23.4, 1e-4, 'A 12 + V 12.4 - kern 1');
      closeTo(measured.height, 20, 1e-4, 'FontAsset mode uses real 20px line height');
      assert.ok(Math.abs(measured.height - 24) > 0.5, 'FontAsset mode does not use the 1.2em guess');

      const laid = engine.layoutText({
        text: 'AV',
        font: { family: 'TestSans', sizePx: 20 },
        whiteSpace: 'nowrap',
      });
      closeTo(laid.width, 23.4, 1e-4);
      closeTo(laid.height, 20, 1e-4);

      // Requested sizePx 40 doubles every metric and advance.
      const f40 = { family: 'TestSans', sizePx: 40 };
      closeTo(engine.metricsProvider.getAdvance(f40, 65), 24, 1e-6);
      closeTo(engine.metricsProvider.getAdvance(f40, 86), 24.8, 1e-6);
      closeTo(engine.metricsProvider.getKern(f40, 65, 86), -2, 1e-6);
      closeTo(engine.metricsProvider.getMetrics(f40).lineHeightPx, 40, 1e-6);
      const measured40 = engine.measureText('AV', { family: 'TestSans', sizePx: 40, whiteSpace: 'nowrap' });
      closeTo(measured40.width, 46.8, 1e-4);
      closeTo(measured40.height, 40, 1e-4);
    } finally {
      engine.dispose();
    }

    // Contrast (M273): the same real shaper + TTF without FontAsset no longer falls back to
    // 1.2em; measureText height comes from the shaper's real metrics (ascent 16 + descent 4).
    // The shaper is supplied explicitly (or via unified-core exports); the legacy standalone
    // shaper wasm option is ignored and never supplies an independent wasm source.
    const legacyEngine = createAssemblyFontEngine({
      shaper: createFontShaper({ wasmBytes }),
      fontBytes: ttf,
      fontFamily: 'TestSans',
    });
    try {
      const legacyMeasured = legacyEngine.measureText('AV', { fontSize: 20, fontFamily: 'TestSans', whiteSpace: 'nowrap' });
      closeTo(legacyMeasured.width, 23.4, 1e-4);
      closeTo(legacyMeasured.height, 20, 1e-4, 'shaper mode uses provider metrics (16 + 4), not the 1.2em guess');
      closeTo(legacyEngine.metricsProvider.getMetrics({ family: 'TestSans', sizePx: 20 }).ascent, 16, 1e-4);
    } finally {
      legacyEngine.dispose();
    }
    assert.throws(
      () => createAssemblyFontEngine({ shaperWasmBytes: wasmBytes, fontBytes: ttf, fontFamily: 'TestSans' }),
      (err) => err && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
      'legacy shaper wasm option alone no longer builds a shaper (ignored, fail-closed)',
    );
  } finally {
    shaper.dispose();
  }
});

const SYSTEM_FONT_CANDIDATES = [
  'C:/Windows/Fonts/segoeui.ttf',
  'C:/Windows/Fonts/arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
];
const SYSTEM_FONT = SYSTEM_FONT_CANDIDATES.find((candidate) => existsSync(candidate)) || null;
const BAKER_PATH = fileURLToPath(new URL('../../tools/font-asset-bake/bake-font-asset.mjs', import.meta.url));
const BAKER_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const HAS_BAKER_CHECK = Boolean(SYSTEM_FONT) && existsSync(BAKER_PATH) && existsSync(BAKER_WASM_URL);

test(
  'M1498 optional: real system TTF baked through tools/font-asset-bake CLI drives FontAsset metrics (skips without system font)',
  { skip: HAS_BAKER_CHECK ? false : 'no system TTF font available on this host' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'm1498-fontasset-'));
    try {
      const outPath = join(dir, 'system.faf1');
      execFileSync(process.execPath, [
        BAKER_PATH,
        '--font', SYSTEM_FONT,
        '--out', outPath,
        '--font-size', '24',
        '--codepoints', '0x41,0x56,0x61',
        '--kern-scope', 'ascii-only',
      ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
      const bytes = new Uint8Array(readFileSync(outPath));
      const decoded = decodeFontAsset(bytes);
      const scale = 32 / decoded.fontSizePx;
      const hasCoverage = decoded.coverageIntervals.length > 0;
      assert.ok(
        !hasCoverage || codePointInIntervals(decoded.coverageIntervals, 0x41),
        'baked system FontAsset coverage includes A',
      );

      const engine = createAssemblyFontEngine({ fontAsset: bytes, fontFamily: 'BakedSystem' });
      try {
        const face = { family: 'BakedSystem', sizePx: 32 };
        const provider = engine.metricsProvider;
        const metrics = provider.getMetrics(face);
        const expectedLineHeight = Math.max(
          decoded.ascent + decoded.descent + decoded.lineGap,
          decoded.ascent + decoded.descent,
        ) * scale;
        assert.equal(metrics.unitsPerEm, decoded.unitsPerEm);
        closeTo(metrics.ascentPx, decoded.ascent * scale, 1e-6, 'ascentPx scaled from baked px');
        closeTo(metrics.descentPx, decoded.descent * scale, 1e-6, 'descentPx scaled from baked px');
        closeTo(metrics.lineGapPx, decoded.lineGap * scale, 1e-6, 'lineGapPx scaled from baked px');
        closeTo(metrics.lineHeightPx, expectedLineHeight, 1e-6, 'lineHeightPx uses real baked metrics');

        const coveredCodePoints = [];
        for (const cp of [0x41, 0x56, 0x61]) {
          if (hasCoverage && !codePointInIntervals(decoded.coverageIntervals, cp)) continue;
          coveredCodePoints.push(cp);
          closeTo(
            provider.getAdvance(face, cp),
            advanceForCodePoint(decoded, cp) * scale,
            1e-6,
            `U+${cp.toString(16)} advance scaled from FAF1`,
          );
        }
        assert.ok(coveredCodePoints.includes(0x41), 'A must be covered');

        const advA = advanceForCodePoint(decoded, 0x41) * scale;
        const advV = advanceForCodePoint(decoded, 0x56) * scale;
        const kernAV = kernForPair(decoded, 0x41, 0x56) * scale;
        closeTo(provider.getKern(face, 0x41, 0x56), kernAV, 1e-6, 'kern scaled from FAF1');

        const measured = engine.measureText('AV', { family: 'BakedSystem', sizePx: 32, whiteSpace: 'nowrap' });
        closeTo(measured.width, advA + advV + kernAV, 1e-4, 'measure width = scaled advances + scaled kern');
        closeTo(measured.height, expectedLineHeight, 1e-4, 'measure height = real baked line height');
      } finally {
        engine.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('M1498 invalid FontAsset options fail closed with INVALID_OPTIONS / SHAPER_REQUIRED', () => {
  const corrupt = SIMPLE_BYTES.slice();
  corrupt[corrupt.length - 1] ^= 0xff;
  assert.throws(
    () => createAssemblyFontEngine({ fontAsset: corrupt }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && err.cause instanceof RangeError
      && /FontAsset|FAF1|checksum/.test(err.message),
    'corrupt FAF1 bytes are rejected with INVALID_OPTIONS and a RangeError cause',
  );
  assert.throws(
    () => createAssemblyFontEngine({
      fontAsset: {
        unitsPerEm: 1000,
        fontSizePx: 1000,
        ascenderUnits: 800,
        descenderUnits: 200,
        lineGapUnits: 0,
        codePoints: [65, 65],
        advancesUnits: [600, 600],
      },
    }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /FontAsset object/.test(err.message)
      && /duplicate codePoint/.test(err.message),
    'duplicate sparse code points in an object asset are rejected',
  );
  assert.throws(
    () => createAssemblyFontEngine({ fontAsset: {} }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS && /FontAsset object/.test(err.message),
    'empty object asset is rejected',
  );
  assert.throws(
    () => createAssemblyFontEngine({ fontAssets: 42 }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS && /options\.fontAssets/.test(err.message),
    'non-object/array fontAssets value is rejected',
  );
  assert.throws(
    () => createAssemblyFontEngine({ fontAssets: {} }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS && /resolved to no FontAsset/.test(err.message),
    'empty fontAssets map is rejected',
  );
  assert.throws(
    () => createAssemblyFontEngine({ fontAsset: SIMPLE_BYTES, fontBytes: new Uint8Array([1, 2, 3]) }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
    'opening raw fontBytes still requires a shaper',
  );
});

test('M159 FontAsset plain-object policy: explicit version or v2 units accepted, version-less legacy px fails closed', () => {
  const legacyPx = {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascent: 800,
    descent: 200,
    lineGap: 40,
    xHeight: 500,
    codePoints: [0x41],
    advances: [620],
    kernPairs: [],
  };

  // Version-less legacy px objects are ambiguous under the FAF1 v2 default: fail closed
  // with the typed INVALID_OPTIONS error and a migration hint instead of guessing v1.
  assert.throws(
    () => createAssemblyFontEngine({ fontAsset: legacyPx, fontFamily: 'LegacyPx' }),
    (err) => err
      && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /FontAsset object/.test(err.message)
      && /version: 1/.test(err.message)
      && /advancesUnits/.test(err.message)
      && err.details
      && err.details.reason === 'FAF1_LEGACY_PX_OBJECT_AMBIGUOUS',
    'version-less legacy px object fails closed with actionable typed error',
  );

  // Explicit version: 1 opts into the legacy v1 px encode path.
  const explicitV1 = createAssemblyFontEngine({
    fontAsset: { ...legacyPx, version: 1 },
    fontFamily: 'LegacyPx',
  });
  try {
    assert.equal(explicitV1.fontAssetBacked, true);
    assert.equal(explicitV1.metricsProvider.getAdvance({ family: 'LegacyPx', sizePx: 20 }, 0x41), 12.4);
  } finally {
    explicitV1.dispose();
  }

  // A decoded v1 object carries version: 1 and re-encodes through the explicit v1 route.
  const decodedV1 = decodeFontAsset(new Uint8Array(readFileSync(FAF1_FIXTURE_URL)));
  assert.equal(decodedV1.version, 1);
  const v1ObjectEngine = createAssemblyFontEngine({ fontAsset: decodedV1, fontFamily: 'FixtureSans' });
  try {
    assert.equal(v1ObjectEngine.metricsProvider.getAdvance({ family: 'FixtureSans', sizePx: 32 }, 0x41), 21);
  } finally {
    v1ObjectEngine.dispose();
  }

  // Version-less units-shaped v2 objects encode through the v2 default.
  const unitsObject = unitsAsset();
  assert.equal('version' in unitsObject, false);
  const fromUnits = createAssemblyFontEngine({ fontAsset: unitsObject, fontFamily: 'UnitsFace' });
  try {
    assert.equal(fromUnits.fontAssetBacked, true);
    assert.equal(fromUnits.metricsProvider.getAdvance({ family: 'UnitsFace', sizePx: 32 }, 0x41), 16);
  } finally {
    fromUnits.dispose();
  }

  // Explicit version: 2 with px-only fields fails closed in the v2 codec.
  assert.throws(
    () => createAssemblyFontEngine({ fontAsset: { ...legacyPx, version: 2 }, fontFamily: 'LegacyPx' }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS && /advancesUnits/.test(err.message),
    'explicit version: 2 requires v2 units fields',
  );

  // A version-less mixed object (px fields plus units metrics but no advancesUnits) fails closed too.
  assert.throws(
    () => createAssemblyFontEngine({
      fontAsset: { ...legacyPx, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40 },
      fontFamily: 'LegacyPx',
    }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS && /advancesUnits/.test(err.message),
    'mixed px/units object without advancesUnits fails closed',
  );
});

// ---------------------------------------------------------------------------
// Phase F F-1: createAir1RuntimeAssembly passthrough. All four options are
// forwarded verbatim; normalization/validation stays in font-engine (single
// source), so assembly-layer errors keep the font-engine codes/messages.
// ---------------------------------------------------------------------------

function createAssemblyFontAssetHandle(overrides = {}) {
  const platform = createFakePlatform({ viewport: { width: 800, height: 600, dpr: 1 } });
  return createAir1RuntimeAssembly({
    platform,
    html: '<div style="width:200px;height:40px">A</div>',
    precompiledRules: EMPTY_RULES_BYTES,
    renderPlanMode: 'kernel',
    styleKernel: { exports: coreV5Exports, memory: coreV5Exports.memory },
    ...overrides,
  });
}

function closeAssemblyHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

test('F-1 assembly: fontAsset FAF1 bytes become the metrics truth source (fontAssetBacked, no shaper wasm needed)', () => {
  const handle = createAssemblyFontAssetHandle({
    // Committed Rust fixture bytes (2232 B): unitsPerEm 2048, fontSizePx 16,
    // A advance 10.5px, ascent 12.796875 / descent 3.203125 / lineGap 0.5234375.
    fontAsset: new Uint8Array(readFileSync(FAF1_FIXTURE_URL)),
    fontAssetFamily: 'FixtureSans',
    fontFamily: 'FixtureSans',
  });
  try {
    assert.equal(handle.fontEngine.fontAssetBacked, true, 'assembly reaches FontAsset provider');
    assert.equal(handle.fontEngine.metricsProvider.fontAssetBacked, true);
    assert.equal(handle.fontEngine.shaper, null, 'FontAsset mode needs no shaper wasm');
    assert.equal(handle.fontEngine.faceOpened, false);
    const fontStats = handle.getStats().font;
    assert.equal(fontStats.metricsSource, 'font-asset');
    assert.equal(fontStats.fontAssetCount, 1);
    assert.deepEqual(fontStats.fontAssetFamilies, ['FixtureSans'], 'fontAssetFamily binding forwarded');

    const provider = handle.fontEngine.metricsProvider;
    const face = { family: 'FixtureSans', sizePx: 32 }; // 32 / 16 = 2
    assert.equal(provider.getAdvance(face, 0x41), 21, 'fixture A advance 10.5px * 2');
    assert.equal(provider.getAdvance(face, 0x56), 20.5, 'fixture V advance 10.25px * 2');
    assert.equal(provider.getAdvance({ family: 'FixtureSans', sizePx: 16 }, 0x41), 10.5, 'baked size returns stored px');
    assert.equal(provider.getKern(face, 0x41, 0x56), -2.5, 'fixture (A,V) kern -1.25px * 2');
    const metrics = provider.getMetrics(face);
    assert.equal(metrics.unitsPerEm, 2048);
    closeTo(metrics.ascentPx, 12.796875 * 2, 1e-9, 'fixture ascent scaled');
    closeTo(metrics.descentPx, 3.203125 * 2, 1e-9, 'fixture descent scaled');
    closeTo(metrics.lineHeightPx, (12.796875 + 3.203125 + 0.5234375) * 2, 1e-9, 'fixture line height scaled');
    assert.equal(metrics.source, 'font-asset');

    // End-to-end through the assembly font engine measure path.
    const measured = handle.fontEngine.measureText('AV', { family: 'FixtureSans', sizePx: 32, whiteSpace: 'nowrap' });
    closeTo(measured.width, 21 + 20.5 - 2.5, 1e-9, 'measureText width = fixture advances + (A,V) kern');
    closeTo(measured.height, (12.796875 + 3.203125 + 0.5234375) * 2, 1e-9, 'FontAsset real line height, not 1.2em');
    assert.ok(Math.abs(measured.height - 32 * 1.2) > 0.5, 'never the legacy 1.2em guess');
  } finally {
    closeAssemblyHandle(handle);
  }
});

test('F-1 assembly: strict mode (default) throws FontAssetMissingAdvanceError for uncovered code points', () => {
  const handle = createAssemblyFontAssetHandle({
    fontAsset: PARTIAL_BYTES,
    fontFamily: 'Partial',
  });
  try {
    assert.equal(handle.fontEngine.fontAssetBacked, true);
    const face = { family: 'Partial', sizePx: 20 };
    const provider = handle.fontEngine.metricsProvider;
    assert.equal(provider.getAdvance(face, 0x41), 12, 'covered A resolves through assembly layer');
    const err = captureMissingAdvance(
      () => provider.getAdvance(face, 0x42),
      'assembly strict: B excluded by coverage intervals',
    );
    assert.equal(err.codePoint, 0x42);
    assert.equal(err.family, 'Partial');
    captureMissingAdvance(
      () => handle.fontEngine.measureText('AB', { family: 'Partial', sizePx: 20, whiteSpace: 'nowrap' }),
      'assembly strict: measureText propagates structured error',
    );
  } finally {
    closeAssemblyHandle(handle);
  }
});

test('F-1 assembly: removed strictFontAsset fails closed at the assembly factory', () => {
  for (const strictFontAsset of [false, true]) {
    assert.throws(
      () => createAssemblyFontAssetHandle({
        fontAsset: PARTIAL_BYTES,
        fontFamily: 'Partial',
        strictFontAsset,
      }),
      (err) => err && err.name === 'AirAssemblyError'
        && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
        && err.details && err.details.reason === 'STRICT_FONT_ASSET_UNSUPPORTED'
        && /strictFontAsset is no longer supported/.test(err.message),
      `assembly rejects strictFontAsset:${strictFontAsset} with INVALID_OPTIONS`,
    );
  }
});

test('F-1 assembly: removed metricsProvider fails closed at the assembly factory', () => {
  const customProvider = {
    hasKerning: false,
    getAdvance() {
      return 7;
    },
    getKern() {
      return 0;
    },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 10, descent: 2, lineGap: 0 };
    },
  };
  for (const options of [
    { fontAsset: PARTIAL_BYTES, fontFamily: 'Partial', metricsProvider: customProvider },
    { fontAsset: PARTIAL_BYTES, fontFamily: 'Partial', metricsProvider: customProvider, strictFontAsset: false },
  ]) {
    assert.throws(
      () => createAssemblyFontAssetHandle(options),
      (err) => err && err.name === 'AirAssemblyError'
        && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
        && err.details && err.details.reason === 'METRICS_PROVIDER_UNSUPPORTED'
        && /metricsProvider is no longer supported/.test(err.message),
      'assembly rejects explicit metricsProvider with INVALID_OPTIONS',
    );
  }
});

test('F-1 assembly: fontAssets multi-asset forms reach the fallback chain (map and ordered array)', () => {
  const mapHandle = createAssemblyFontAssetHandle({
    fontAsset: LATIN_BYTES,
    fontFamily: 'LatinAsset',
    fontAssets: { CjkAsset: CJK_BYTES },
  });
  try {
    assert.equal(mapHandle.getStats().font.fontAssetCount, 2);
    assert.deepEqual(mapHandle.getStats().font.fontAssetFamilies, [null, 'CjkAsset']);
    const provider = mapHandle.fontEngine.metricsProvider;
    assert.equal(provider.getAdvance({ family: 'LatinAsset', sizePx: 20 }, 0x41), 12.4, 'primary LatinAsset advance');
    assert.equal(provider.getAdvance({ family: 'LatinAsset', sizePx: 20 }, 0x6700), 20, 'fallback CjkAsset advance through assembly');
    const cjkMetrics = provider.getMetrics({ family: 'CjkAsset', sizePx: 20 });
    assert.equal(cjkMetrics.unitsPerEm, 2048);
    assert.equal(cjkMetrics.family, 'CjkAsset');
    const measured = mapHandle.fontEngine.measureText('A\u6700V', { family: 'LatinAsset', sizePx: 20, whiteSpace: 'nowrap' });
    closeTo(measured.width, 12.4 + 20 + 14, 1e-9, 'mixed-script width via assembly font engine');
  } finally {
    closeAssemblyHandle(mapHandle);
  }

  const arrayHandle = createAssemblyFontAssetHandle({
    fontAsset: LATIN_BYTES,
    fontFamily: 'LatinAsset',
    fontAssets: [CJK_BYTES],
  });
  try {
    assert.equal(arrayHandle.getStats().font.fontAssetCount, 2);
    assert.deepEqual(arrayHandle.getStats().font.fontAssetFamilies, [null, null]);
    assert.equal(
      arrayHandle.fontEngine.metricsProvider.getAdvance({ family: 'LatinAsset', sizePx: 20 }, 0x6700),
      20,
      'ordered-array fallback asset resolves through assembly',
    );
  } finally {
    closeAssemblyHandle(arrayHandle);
  }

  // fontAssets alone (no primary fontAsset) also activates FontAsset mode.
  const onlyHandle = createAssemblyFontAssetHandle({
    fontAssets: { CjkAsset: CJK_BYTES },
    fontFamily: 'CjkAsset',
  });
  try {
    assert.equal(onlyHandle.fontEngine.fontAssetBacked, true);
    assert.equal(onlyHandle.getStats().font.fontAssetCount, 1);
    assert.equal(
      onlyHandle.fontEngine.metricsProvider.getAdvance({ family: 'CjkAsset', sizePx: 20 }, 0x6700),
      20,
    );
  } finally {
    closeAssemblyHandle(onlyHandle);
  }
});

test('F-1 assembly: invalid FontAsset options fail closed through createAir1RuntimeAssembly', () => {
  const corrupt = SIMPLE_BYTES.slice();
  corrupt[corrupt.length - 1] ^= 0xff;
  const cases = [
    {
      label: 'corrupt FAF1 bytes',
      options: { fontAsset: corrupt },
      pattern: /FontAsset|FAF1|checksum/,
    },
    {
      label: 'empty object asset',
      options: { fontAsset: {} },
      pattern: /FontAsset object/,
    },
    {
      label: 'non-object fontAssets',
      options: { fontAssets: 42 },
      pattern: /options\.fontAssets/,
    },
    {
      label: 'empty fontAssets map',
      options: { fontAssets: {} },
      pattern: /resolved to no FontAsset/,
    },
  ];
  for (const { label, options, pattern } of cases) {
    assert.throws(
      () => createAssemblyFontAssetHandle(options),
      (err) => err && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS && pattern.test(err.message),
      `assembly layer rejects ${label} with INVALID_OPTIONS`,
    );
  }
  // Raw face bytes still require a shaper even when a FontAsset is supplied:
  // the passthrough must not mask the font-engine SHAPER_REQUIRED branch.
  assert.throws(
    () => createAssemblyFontAssetHandle({
      fontAsset: SIMPLE_BYTES,
      fontBytes: new Uint8Array([1, 2, 3]),
    }),
    (err) => err && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
    'assembly layer keeps SHAPER_REQUIRED for raw fontBytes without shaper',
  );
});
