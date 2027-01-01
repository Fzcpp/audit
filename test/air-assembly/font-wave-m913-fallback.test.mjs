import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';

// M913: assembly engine exposes per-code-point fontId + runs through its
// multi-face metrics provider; real Windows fonts only when present.

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const MSYH_PATH = 'C:/Windows/Fonts/msyh.ttc';
const hasRealFonts = existsSync(SEG_PATH) && existsSync(MSYH_PATH);

function fakeFaces() {
  // Minimal valid TTFs are heavy to hand-build here; the assembly tests use
  // the real shaper wasm + byte fixtures from assembly-font-fallback instead.
  // This file covers the fake-provider path via an injected metricsProvider.
  return null;
}

test('M913 assembly: FontAsset family chain glyphs carry fontId and runs (injected metricsProvider removed)', () => {
  // M273: the injected metricsProvider escape hatch is removed; the same per-code-point
  // fontId/runs contract now comes from the sole Rust FontAsset authority (two family-bound
  // FontAssets baked at fontSizePx 16 -> 1000 unitsPerEm: LAT 10px advances, CJK 16px).
  const engine = createAssemblyFontEngine({
    fontAsset: {
      family: 'LAT',
      asset: {
        version: 2,
        unitsPerEm: 1000,
        fontSizePx: 16,
        ascenderUnits: 750,
        descenderUnits: 250,
        lineGapUnits: 0,
        faceIndex: 0,
        fontHash: 0x10101010,
        codePoints: [0x20, 0x61, 0x62],
        advancesUnits: [250, 625, 625],
      },
    },
    fontAssets: {
      CJK: {
        version: 2,
        unitsPerEm: 1000,
        fontSizePx: 16,
        ascenderUnits: 750,
        descenderUnits: 250,
        lineGapUnits: 0,
        faceIndex: 0,
        fontHash: 0x20202020,
        codePoints: [0x6700],
        advancesUnits: [1000],
      },
    },
  });
  try {
    const r = engine.layoutText({
      text: 'ab最',
      font: { family: 'LAT', familyList: ['LAT', 'CJK'], sizePx: 16 },
    });
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.fontId), [
      'LAT|400|normal|0', 'LAT|400|normal|0', 'CJK|400|normal|0',
    ]);
    assert.deepEqual(r.runs.map((run) => run.text), ['ab', '最']);
    assert.equal(engine.measureText('ab最', { familyList: ['LAT', 'CJK'], sizePx: 16 }).width, 36);
    assert.equal(engine.getStats().metricsSource, 'font-asset');
  } finally {
    engine.dispose();
  }
});

test('M913 assembly: options.metricsProvider injection fails closed (FontAsset is the only metric authority)', () => {
  const provider = {
    getAdvance() { return 10; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  assert.throws(
    () => createAssemblyFontEngine({ metricsProvider: provider }),
    (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS'
      && err.details && err.details.reason === 'METRICS_PROVIDER_UNSUPPORTED',
    'explicit JS metricsProvider injection is rejected',
  );
});

test('M913 assembly real fonts (skipped without Windows fonts): multi-face fontId runs', { skip: !hasRealFonts }, () => {
  const wasmBytes = new Uint8Array(readFileSync(new URL(
    '../../crates/audit-core/dist/audit_core.wasm', import.meta.url,
  )));
  const seg = new Uint8Array(readFileSync(SEG_PATH));
  const msyh = new Uint8Array(readFileSync(MSYH_PATH));
  const engine = createAssemblyFontEngine({
    shaperExports: new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports,
    fontFaces: [
      { family: 'Segoe UI', bytes: seg, weight: 400, style: 'normal', faceIndex: 0 },
      { family: 'Microsoft YaHei', bytes: msyh, weight: 400, style: 'normal', faceIndex: 0 },
    ],
    fontFamilies: ['Segoe UI', 'Microsoft YaHei'],
  });
  try {
    const font = { family: 'Segoe UI', familyList: ['Segoe UI', 'Microsoft YaHei'], sizePx: 16 };
    const r = engine.layoutText({ text: 'Record 最高分 123', font });
    assert.deepEqual(r.runs.map((run) => run.text), ['Record ', '最高分', ' 123']);
    assert.equal(r.lines[0].glyphs[7].fontId, 'Microsoft YaHei|400|normal|0');
    assert.equal(r.lines[0].glyphs[0].fontId, 'Segoe UI|400|normal|0');
    const measured = engine.measureText('Record 最高分 123', font);
    assert.ok(Math.abs(measured.width - r.lines[0].width) < 1e-4);
    assert.equal(engine.metricsProvider.resolveForCodePoint(font, 0x6700).fontId, 'Microsoft YaHei|400|normal|0');
    assert.equal(engine.metricsProvider.resolveForCodePoint(font, 0x6700).covered, true);
    assert.equal(engine.resolveRasterFont(font, 0x6700).family, 'Microsoft YaHei');
    assert.equal(engine.resolveRasterFont(font, 0x52).family, 'Segoe UI');
    const unknown = engine.metricsProvider.resolveForCodePoint(font, 0x10ffff);
    assert.equal(unknown.covered, false);
    assert.equal(typeof engine.metricsProvider.getAdvance(font, 0x10ffff), 'number');
  } finally {
    engine.dispose();
  }
});
