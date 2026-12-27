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

test('M913 assembly: injected fallback provider glyphs carry fontId and runs', () => {
  const wasmBytes = new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
  const provider = {
    hasKerning: true,
    getAdvance(face, cp) {
      if (cp === 0x20) return 4;
      return cp >= 0x4e00 ? 16 : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
    resolveForCodePoint(face, cp) {
      const cjk = cp >= 0x4e00;
      return {
        codePoint: cp,
        face: cjk ? 'CJK' : 'LAT',
        fontId: cjk ? 'CJK|400|normal|0' : 'LAT|400|normal|0',
        covered: true,
      };
    },
  };
  const engine = createAssemblyFontEngine({ shaperWasmBytes: wasmBytes, metricsProvider: provider });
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
  } finally {
    engine.dispose();
  }
});

test('M913 assembly real fonts (skipped without Windows fonts): multi-face fontId runs', { skip: !hasRealFonts }, () => {
  const wasmBytes = new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
  const seg = new Uint8Array(readFileSync(SEG_PATH));
  const msyh = new Uint8Array(readFileSync(MSYH_PATH));
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: wasmBytes,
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
