// M550: CSS font-family stack selection with generic monospace matching and per-code-point
// glyph fallback over prebaked FontAssets (FAF1).
//
// Locks the browser-adapter root cause fix: `<kbd>` uses `font-family: var(--font-mono)`
// ("Cascadia Code", SFMono-Regular, Consolas, ...); the prebaked stack carries family
// metadata so Latin + arrow glyphs measure with the matched monospace FontAsset advances
// while CJK code points the monospace asset does not cover fall back to the primary CJK asset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { parseArgs } from '../../tools/browser-adapter/build-game-adapter.mjs';
import { resolveAdapterPrebakeBootOptions } from '../../tools/browser-adapter/runtime/air-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const CORE_MODULE = new WebAssembly.Module(CORE_BYTES);

function syntheticAsset({ fontHash, codePoints, advancesUnits, coverageIntervals }) {
  return {
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash,
    codePoints,
    advancesUnits,
    coverageIntervals,
  };
}

// Primary CJK proportional face (Microsoft YaHei proxy): A 704, ← full-width 1000, 空 1000.
function primaryCjkAsset() {
  return syntheticAsset({
    fontHash: 0x11111111,
    codePoints: [0x20, 0x41, 0x2190, 0x7a7a],
    advancesUnits: [250, 704, 1000, 1000],
    coverageIntervals: [{ start: 0x20, end: 0x7a7a }],
  });
}

// Monospace face (Cascadia Code proxy): A 586, ← 586, no CJK coverage.
function monospaceAsset() {
  return syntheticAsset({
    fontHash: 0x22222222,
    codePoints: [0x20, 0x41, 0x2190],
    advancesUnits: [250, 586, 586],
    coverageIntervals: [{ start: 0x20, end: 0x2190 }],
  });
}

const MONO_FAMILY_CSS = '"Cascadia Code", SFMono-Regular, Consolas, monospace';
const MONO_FAMILY_LIST = ['Cascadia Code', 'SFMono-Regular', 'Consolas', 'monospace'];

function createStackEngine(options = {}) {
  return createAssemblyFontEngine({
    fontAsset: { family: 'Microsoft YaHei', asset: primaryCjkAsset() },
    fontAssets: [{ family: 'Cascadia Code', asset: monospaceAsset() }],
    ...options,
  });
}

function createKernelStackEngine() {
  const exports = new WebAssembly.Instance(CORE_MODULE, {}).exports;
  return createStackEngine({ shaperExports: exports });
}

function glyphAdvances(result) {
  return result.lines[0].glyphs.map((glyph) => ({
    codePoint: glyph.codePoint,
    advancePx: Number(glyph.advancePx.toFixed(2)),
    fontId: glyph.fontId,
  }));
}

test('M550 (a): font-family matching selects the monospace FontAsset for Latin and arrow glyphs', () => {
  for (const [label, createEngine] of [['js-oracle', createStackEngine], ['unified-core kernel', createKernelStackEngine]]) {
    const engine = createEngine();
    try {
      const style = { family: MONO_FAMILY_CSS, sizePx: 10 };
      const laid = engine.layoutText({ text: 'A\u2190\u7a7a', font: style, whiteSpace: 'nowrap' });
      assert.deepEqual(glyphAdvances(laid), [
        { codePoint: 0x41, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
        { codePoint: 0x2190, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
        { codePoint: 0x7a7a, advancePx: 10, fontId: 'Microsoft YaHei|400|normal|0' },
      ], `${label}: A and ← measure with Cascadia 5.86px; 空 falls back to the primary CJK asset`);
      assert.ok(Math.abs(laid.width - 21.72) <= 0.01, `${label}: line width = 5.86 + 5.86 + 10`);
      assert.deepEqual(laid.runs.map((run) => run.text), ['A\u2190', '\u7a7a'], `${label}: run split follows glyph coverage`);
      assert.equal(
        engine.metricsProvider.getAdvanceForCodePoint({ familyList: MONO_FAMILY_LIST, sizePx: 10 }, 0x2190).advance,
        5.86,
        `${label}: metrics provider resolves ← to Cascadia advance`,
      );
      const measured = engine.measureText('A\u2190\u7a7a', style);
      assert.ok(Math.abs(measured.width - 21.72) <= 0.01, `${label}: measureText uses the same per-code-point stack`);
      if (label === 'unified-core kernel') {
        assert.equal(engine.getStats().textLayoutKernel, 'unified-core', 'kernel facade is active');
      }
    } finally {
      engine.dispose();
    }
  }
});

test('M550 (b): CJK code points missing from the monospace asset fall back to the primary CJK font', () => {
  const engine = createStackEngine();
  try {
    const style = { family: MONO_FAMILY_CSS, sizePx: 10 };
    const resolved = engine.metricsProvider.resolveForCodePoint(style, 0x7a7a);
    assert.equal(resolved.face, 'Microsoft YaHei');
    assert.equal(resolved.covered, true);
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, 0x7a7a).advance, 10);
    // Pure CJK text still uses the primary asset end to end.
    const cjkOnly = engine.layoutText({ text: '\u7a7a', font: style, whiteSpace: 'nowrap' });
    assert.deepEqual(glyphAdvances(cjkOnly), [
      { codePoint: 0x7a7a, advancePx: 10, fontId: 'Microsoft YaHei|400|normal|0' },
    ]);
  } finally {
    engine.dispose();
  }
});

test('M550 (c): text without a matching family keeps the primary default font', () => {
  const engine = createStackEngine();
  try {
    for (const style of [
      { family: 'NoSuchFamily', sizePx: 10 },
      { familyList: ['NoSuchFamily', 'sans-serif'], sizePx: 10 },
      { sizePx: 10 },
    ]) {
      const laid = engine.layoutText({ text: 'A\u2190\u7a7a', font: style, whiteSpace: 'nowrap' });
      assert.deepEqual(glyphAdvances(laid), [
        { codePoint: 0x41, advancePx: 7.04, fontId: 'Microsoft YaHei|400|normal|0' },
        { codePoint: 0x2190, advancePx: 10, fontId: 'Microsoft YaHei|400|normal|0' },
        { codePoint: 0x7a7a, advancePx: 10, fontId: 'Microsoft YaHei|400|normal|0' },
      ], `unmatched family ${JSON.stringify(style)} keeps primary metrics`);
    }
  } finally {
    engine.dispose();
  }
});

test('M550 (d): generic monospace matches registered monospace fonts by family name or monospace tag', () => {
  const engine = createStackEngine();
  try {
    for (const family of ['monospace', 'ui-monospace', 'Consolas, monospace']) {
      const style = { family, sizePx: 10 };
      const laid = engine.layoutText({ text: 'A\u2190', font: style, whiteSpace: 'nowrap' });
      assert.deepEqual(glyphAdvances(laid), [
        { codePoint: 0x41, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
        { codePoint: 0x2190, advancePx: 5.86, fontId: 'Cascadia Code|400|normal|0' },
      ], `generic family ${JSON.stringify(family)} selects Cascadia Code`);
    }
  } finally {
    engine.dispose();
  }
  // A descriptor with no family name but an explicit monospace tag still matches `monospace`.
  const tagged = createAssemblyFontEngine({
    fontAsset: { family: 'Microsoft YaHei', asset: primaryCjkAsset() },
    fontAssets: [{ monospace: true, asset: monospaceAsset() }],
  });
  try {
    const laid = tagged.layoutText({ text: 'A\u2190', font: { family: 'monospace', sizePx: 10 }, whiteSpace: 'nowrap' });
    assert.deepEqual(glyphAdvances(laid).map((glyph) => glyph.advancePx), [5.86, 5.86]);
  } finally {
    tagged.dispose();
  }
});

test('M550 builder/adapter: --font-fallback-family pairs with --font-fallback and prebake bindings reach boot', () => {
  const parsed = parseArgs([
    '--game', 'g', '--games-root', '/g', '--out-root', '/o',
    '--font', '/tmp/primary.ttf',
    '--font-fallback', '/tmp/fb1.ttf',
    '--font-fallback-family', 'Segoe UI Symbol',
    '--font-fallback=/tmp/fb2.ttf',
    '--font-fallback-family=Cascadia Code',
  ]);
  assert.deepEqual(parsed.fontFallbackPaths, ['/tmp/fb1.ttf', '/tmp/fb2.ttf']);
  assert.deepEqual(parsed.fontFallbackFamilies, ['Segoe UI Symbol', 'Cascadia Code']);

  // Backwards compatibility: --font-fallback without a family keeps null slots.
  const plain = parseArgs(['--game', 'g', '--games-root', '/g', '--out-root', '/o', '--font-fallback', '/tmp/x.ttf']);
  assert.deepEqual(plain.fontFallbackFamilies, [null]);
  assert.throws(
    () => parseArgs(['--game', 'g', '--games-root', '/g', '--out-root', '/o', '--font-fallback-family', 'Orphan']),
    /--font-fallback-family 必须紧跟对应的 --font-fallback/,
  );

  const page = 'https://example.github.io/lowpoly-game/audit/bravo/index.html';
  const out = resolveAdapterPrebakeBootOptions({
    prebake: {
      rules: 'rules.apr1',
      keyframes: 'keyframes.json',
      fontAsset: { file: 'font.faf1', family: 'Game Sans' },
      fallbackFontAssets: [
        { file: 'font-fallback-1.faf1', format: 'FAF1', family: 'Segoe UI Symbol' },
        { file: 'font-fallback-2.faf1', format: 'FAF1', family: 'Cascadia Code', monospace: true },
        { file: 'font-fallback-3.faf1', format: 'FAF1', family: null },
      ],
    },
  }, {}, page);
  assert.deepEqual(out.fallbackFontAssetUrls, [
    'https://example.github.io/lowpoly-game/audit/bravo/font-fallback-1.faf1',
    'https://example.github.io/lowpoly-game/audit/bravo/font-fallback-2.faf1',
    'https://example.github.io/lowpoly-game/audit/bravo/font-fallback-3.faf1',
  ]);
  assert.deepEqual(out.fallbackFontAssetBindings, [
    { url: out.fallbackFontAssetUrls[0], family: 'Segoe UI Symbol', monospace: false },
    { url: out.fallbackFontAssetUrls[1], family: 'Cascadia Code', monospace: true },
    { url: out.fallbackFontAssetUrls[2], family: null, monospace: false },
  ]);
  assert.equal(out.fontAssetFamily, 'Game Sans', 'fallback bindings never alter the primary family binding');
});
