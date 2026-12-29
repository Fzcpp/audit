import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { AirFontShaper, createFontShaper, createFontShaperAsync } from '../../src/air-font/font-shaper.mjs';
import { createAtlasFromManifest } from '../../tools/air-font-bake/atlas-plan.mjs';

// M644 remaining M630 followups, all additive/localized:
// - glyph-atlas fontFields family trim (bake normalizeFamily already trims;
//   runtime with '  Sans ' previously missed every baked key).
// - emitGlyphQuads phases:4 with fallbackFonts only (no primary font):
//   phase must still be selected for the fallback lookup.
// - createFontShaper/createFontShaperAsync must forward metricsCacheLimit
//   (previously dropped at every factory return site -> always default 64).
// - text-layout emoji break guards: regional-indicator pairs (flags) and
//   emoji skin-tone modifiers must not be split across lines.

const FONT = { family: 'Sans', weight: 400, style: 'normal', sizePx: 16 };
const lineAt = (x) => [{ baselineY: 20, glyphs: [{ codePoint: 65, x }] }];

test('M644: runtime fontFields trims family (incl. fontFamily alias) to match bake keys', () => {
  const atlas = createGlyphAtlas({});
  atlas.addGlyph({ key: 'Sans|400|normal|16|65', width: 10, height: 10, bearingX: 0, baselineY: 8, advancePx: 10, codePoint: 65 });
  assert.equal(emitGlyphQuads({ lines: lineAt(0), atlas, font: { family: '  Sans ', weight: 400, style: 'normal', sizePx: 16 } }).length, 1);
  assert.equal(emitGlyphQuads({ lines: lineAt(0), atlas, font: { fontFamily: ' Sans ', weight: 400, style: 'normal', sizePx: 16 } }).length, 1);
  // Whitespace-only family falls back to the 'font' default bucket.
  assert.equal(emitGlyphQuads({ lines: lineAt(0), atlas, font: { family: '   ', weight: 400, style: 'normal', sizePx: 16 } }).length, 0);
});

function phaseManifest(prefix, presentPhases) {
  const glyphs = presentPhases.map((p) => ({
    codePoint: 65, char: 'A', phase: p, key: `${prefix}|400|normal|16|65|p${p}`, page: 0,
    x: p * 12, y: 0, w: 12, h: 14, offsetX: 1, offsetY: -11, baseline: 11,
    bearingX: 1, bearingY: 11, advancePx: 12, advanceCssPx: 12, phaseOffsetPx: p / 4,
  }));
  return {
    pages: [{ pageIndex: 0, width: 128, height: 128, format: 'r8', glyphCount: glyphs.length }],
    glyphs, phases: 4, pageWidth: 128, pageHeight: 128, padding: 2, maxPages: 4,
  };
}

test('M644: phases:4 fallback-only lookup selects the pen phase (no primary font)', () => {
  const atlas = createAtlasFromManifest(phaseManifest('FB', [0, 1, 2, 3]));
  const fallbackFonts = [{ family: 'FB', weight: 400, style: 'normal', sizePx: 16 }];
  const q1 = emitGlyphQuads({ lines: lineAt(0.13), atlas, phases: 4, fallbackFonts });
  assert.equal(q1.length, 1);
  assert.equal(q1[0].key, 'FB|400|normal|16|65|p1');
  const q2 = emitGlyphQuads({ lines: lineAt(0.62), atlas, phases: 4, fallbackFonts });
  assert.equal(q2[0].key, 'FB|400|normal|16|65|p2');
  // Default phases:1 with fallback-only keeps the historical bare-codepoint
  // path and returns some phase variant (insertion-ordered p0 here); only
  // phases:4 opts into exact-phase selection.
  const qd = emitGlyphQuads({ lines: lineAt(0.13), atlas, fallbackFonts });
  assert.equal(qd.length, 1);
  assert.equal(qd[0].key, 'FB|400|normal|16|65|p0');
});

function mockExports() {
  return {
    memory: { buffer: new ArrayBuffer(64 * 1024) },
    fs_input_capacity: () => 64 * 1024,
    fs_input_ensure_capacity: () => 256,
    fs_input_ptr: () => 256,
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 7,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1100,
    fs_advance_of: () => 12,
    fs_kern_of: () => 0,
    fs_output_ptr: () => 0,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
  };
}

test('M644: shaper factories forward metricsCacheLimit (sync, instantiate, async)', async () => {
  assert.equal(createFontShaper({ exports: mockExports(), metricsCacheLimit: 2 }).metricsCacheLimit, 2);
  assert.equal(createFontShaper({ instantiate: () => mockExports(), metricsCacheLimit: 3 }).metricsCacheLimit, 3);
  assert.equal(createFontShaper({ exports: mockExports() }).metricsCacheLimit, 64);
  assert.equal((await createFontShaperAsync({ exports: mockExports(), metricsCacheLimit: 5 })).metricsCacheLimit, 5);
  // Invalid values still fall back to the default (constructor contract).
  assert.equal(new AirFontShaper(mockExports(), { metricsCacheLimit: 2.5 }).metricsCacheLimit, 64);
  assert.equal(createFontShaper({ exports: mockExports(), metricsCacheLimit: 0 }).metricsCacheLimit, 0);
});

const provider = {
  getAdvance(face, cp) { return cp === 32 ? 5 : 10; },
  getKern() { return 0; },
  getMetrics() { return { unitsPerEm: 1000, ascent: 8, descent: 2, lineGap: 0 }; },
};
function layoutLines(text, maxWidth) {
  const r = layoutText({ text, font: { family: 'T', sizePx: 10 }, maxWidth, metricsProvider: provider });
  return r.lines.map((l) => l.text);
}

test('M644: regional-indicator flag pairs are never split across lines', () => {
  // 'a' + RI-pair flag + 'b' at width 25: the pair moves whole to its own line
  // (flag+b would be 30px > 25px, so greedy layout puts 'b' on line 3).
  assert.deepEqual(layoutLines('a\u{1F1FA}\u{1F1F8}b', 25), ['a', '\u{1F1FA}\u{1F1F8}', 'b']);
  // Two flags (4 RIs) may break between pairs but never inside one.
  assert.deepEqual(
    layoutLines('\u{1F1FA}\u{1F1F8}\u{1F1E8}\u{1F1E6}', 25),
    ['\u{1F1FA}\u{1F1F8}', '\u{1F1E8}\u{1F1E6}'],
  );
});

test('M644: emoji skin-tone modifier stays with its base character', () => {
  // thumbs-up + medium skin tone (U+1F44D U+1F3FD): the modifier never starts
  // a line alone, and the base+modifier sequence moves whole.
  assert.deepEqual(layoutLines('a\u{1F44D}\u{1F3FD}b', 25), ['a', '\u{1F44D}\u{1F3FD}', 'b']);
});

test('M644: pre-existing CJK/Jamo break behavior unchanged', () => {
  assert.deepEqual(layoutLines('\uAC00\uAC01\uAC02', 25), ['\uAC00\uAC01', '\uAC02']);
  assert.deepEqual(layoutLines('ab\u3002cd', 25), ['ab\u3002', 'cd']);
  // Latin combining sequences have no intra-word break opportunity (CSS/LB18);
  // the over-wide run stays on one line rather than splitting a grapheme.
  assert.deepEqual(layoutLines('e\u0301e\u0301e\u0301', 25), ['e\u0301e\u0301e\u0301']);
});
