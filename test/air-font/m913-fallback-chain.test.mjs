import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { layoutText, segmentFallbackRuns } from '../../src/air-font/text-layout.mjs';
import { createFontStack } from '../../src/air-font-stack/index.mjs';

// M913: per-code-point fallback segmentation + per-run measurement.
// Fake coverage maps stay deterministic on every host; real Windows fonts
// run only when present (fs.existsSync) so CI without fonts skips cleanly.

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const MSYH_PATH = 'C:/Windows/Fonts/msyh.ttc';
const hasRealFonts = existsSync(SEG_PATH) && existsSync(MSYH_PATH);

function wasmBytes() {
  return new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
}

function realFaces() {
  return [
    { family: 'Segoe UI', bytes: new Uint8Array(readFileSync(SEG_PATH)), weight: 400, style: 'normal', faceIndex: 0 },
    { family: 'Microsoft YaHei', bytes: new Uint8Array(readFileSync(MSYH_PATH)), weight: 400, style: 'normal', faceIndex: 0 },
  ];
}

// --- segmentFallbackRuns (pure grapheme grouping) --------------------------

test('M913 segmentFallbackRuns: combining mark stays with its base', () => {
  const runs = segmentFallbackRuns('a\u0301最𐀀', (cp) => (cp > 0x2000 ? 'CJK' : 'LAT'));
  assert.deepEqual(runs.map((r) => r.text), ['a\u0301', '最𐀀']);
  assert.deepEqual(runs.map((r) => r.fontId), ['LAT', 'CJK']);
  assert.deepEqual(runs[0].codePoints, [0x61, 0x301]);
  assert.equal(runs[0].start, 0);
  assert.equal(runs[0].end, 2);
  assert.equal(runs[1].start, 2);
});

test('M913 segmentFallbackRuns: variation selector and ZWJ emoji never split', () => {
  const vs = segmentFallbackRuns('✈\uFE0F!', (cp) => (cp === 0x21 ? 'LAT' : 'EMOJI'));
  assert.deepEqual(vs.map((r) => r.text), ['✈\uFE0F', '!']);
  assert.equal(vs[0].end, 2);
  const zwj = segmentFallbackRuns('👩‍💻a', (cp) => (cp === 0x61 ? 'LAT' : 'EMOJI'));
  assert.deepEqual(zwj.map((r) => r.text), ['👩‍💻', 'a']);
  assert.deepEqual(zwj[0].codePoints, [0x1f469, 0x200d, 0x1f4bb]);
});

test('M913 segmentFallbackRuns: lone surrogate pair code point stays whole', () => {
  const runs = segmentFallbackRuns('𐀀a', (cp) => (cp === 0x61 ? 'LAT' : 'ASTRAL'));
  assert.equal(runs.length, 2);
  assert.equal(runs[0].text, '𐀀');
  assert.deepEqual(runs[0].codePoints, [0x10000]);
  assert.equal(runs[0].end, 2);
});

test('M913 segmentFallbackRuns: rejects non-string text and non-function resolver', () => {
  assert.throws(() => segmentFallbackRuns(42, () => 'X'), TypeError);
  assert.throws(() => segmentFallbackRuns('ab', null), TypeError);
  assert.deepEqual(segmentFallbackRuns('', () => 'X'), []);
});

// --- fake provider through layoutText ---------------------------------------

function fakeProvider() {
  const calls = [];
  const resolve = (face, cp) => {
    const cjk = cp >= 0x4e00 && cp <= 0x9fff;
    return { codePoint: cp, face: cjk ? 'CJK' : 'LAT', fontId: cjk ? 'CJK|400|normal|0' : 'LAT|400|normal|0', covered: true };
  };
  return {
    calls,
    hasKerning: true,
    getAdvance(face, cp) {
      calls.push(cp);
      if (cp === 0x20) return 4;
      return cp >= 0x4e00 && cp <= 0x9fff ? 16 : 10;
    },
    getKern(face, a, b) {
      // Cross-face kern trap: layout must zero it at a fontId boundary.
      return -5;
    },
    getMetrics() {
      return { ascent: 12, descent: 4, lineGap: 0 };
    },
    resolveForCodePoint(face, cp) {
      return resolve(face, cp);
    },
  };
}

test('M913 layoutText fake: mixed boundaries, per-glyph fontId and runs', () => {
  const provider = fakeProvider();
  const r = layoutText({
    text: 'Record 最高分 123',
    font: { family: 'LAT, CJK', familyList: ['LAT', 'CJK'], sizePx: 16 },
    metricsProvider: provider,
  });
  const glyphs = r.lines[0].glyphs;
  assert.deepEqual(glyphs.map((g) => g.fontId), [
    'LAT|400|normal|0', 'LAT|400|normal|0', 'LAT|400|normal|0', 'LAT|400|normal|0',
    'LAT|400|normal|0', 'LAT|400|normal|0', 'LAT|400|normal|0',
    'CJK|400|normal|0', 'CJK|400|normal|0', 'CJK|400|normal|0',
    'LAT|400|normal|0', 'LAT|400|normal|0', 'LAT|400|normal|0', 'LAT|400|normal|0',
  ]);
  assert.deepEqual(r.runs.map((run) => run.text), ['Record ', '最高分', ' 123']);
  assert.deepEqual(r.runs.map((run) => run.fontId), [
    'LAT|400|normal|0', 'CJK|400|normal|0', 'LAT|400|normal|0',
  ]);
  // Per-run advance sum: Latin at 10/space 4, CJK at 16, kern -5 only
  // inside a face. 'Record ' has 7 glyphs => 6 internal pairs (-30).
  // Cross-face pairs (d->最, 分->space) contribute 0.
  const latinRun = 6 * 10 + 4 - 5 * 6; // 64 - 30 = 34
  const cjkRun = 3 * 16 - 5 * 2;
  const tailRun = 4 + 3 * 10 - 5 * 3;
  assert.equal(r.lines[0].width, latinRun + cjkRun + tailRun);
});

test('M913 layoutText fake: legacy provider without fontId stays unchanged', () => {
  const legacy = {
    getAdvance(face, cp) { return cp === 0x20 ? 4 : 10; },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const r = layoutText({ text: 'ab最', font: { sizePx: 16 }, metricsProvider: legacy });
  assert.equal(r.runs, undefined);
  for (const g of r.lines[0].glyphs) assert.equal('fontId' in g, false);
  assert.equal(r.lines[0].width, 30);
});

test('M913 layoutText fake: getFontId-only provider is honored without resolve', () => {
  const provider = {
    getAdvance(face, cp) { return cp >= 0x4e00 ? 16 : 10; },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
    getFontId(face, cp) { return cp >= 0x4e00 ? 'CJK|400|normal|0' : 'LAT|400|normal|0'; },
  };
  const r = layoutText({
    text: 'ab最',
    font: { familyList: ['LAT', 'CJK'], sizePx: 16 },
    metricsProvider: provider,
  });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.fontId), [
    'LAT|400|normal|0', 'LAT|400|normal|0', 'CJK|400|normal|0',
  ]);
  assert.deepEqual(r.runs.map((run) => run.text), ['ab', '最']);
});

// --- real fonts (guarded) -----------------------------------------------------

test('M913 real fonts (skipped without Windows fonts): Seg UI + YaHei chain', { skip: !hasRealFonts }, () => {
  const faces = realFaces();
  const stack = createFontStack({ faces });
  // cmap coverage: Segoe lacks CJK, YaHei covers it.
  assert.equal(stack.hasCodePoint(faces[0], 0x6700), false);
  assert.equal(stack.hasCodePoint(faces[1], 0x6700), true);
  assert.equal(stack.forCodePoint('Segoe UI', {}, 0x6700).family, 'Microsoft YaHei');
  // resolveChain keeps the exact CSS list (generic suites pin this).
  assert.deepEqual(stack.resolveChain('Segoe UI', {}).map((f) => f.family), ['Segoe UI']);

  const shaper = createFontShaper({ wasmBytes: wasmBytes() });
  try {
    shaper.openFace(faces[0].bytes, { family: 'Segoe UI', fontSizePx: 16, weight: 400, faceIndex: 0 });
    shaper.openFace(faces[1].bytes, { family: 'Microsoft YaHei', fontSizePx: 16, weight: 400, faceIndex: 0 });
    const byFace = new Map(faces.map((f) => [f.family, f]));
    const provider = shaper.toFallbackMetricsProvider({
      coverage: {
        hasCodePoint(face, cp) {
          const f = byFace.get(face.family);
          return f ? stack.hasCodePoint(f, cp) : false;
        },
      },
    });
    const font = { family: 'Segoe UI, Microsoft YaHei', familyList: ['Segoe UI', 'Microsoft YaHei'], sizePx: 16 };
    const text = 'Record 最高分 123';
    const r = layoutText({ text, font, metricsProvider: provider });
    const glyphs = r.lines[0].glyphs;
    assert.equal(glyphs[7].fontId, 'Microsoft YaHei|400|normal|0');
    assert.equal(glyphs[0].fontId, 'Segoe UI|400|normal|0');
    assert.deepEqual(r.runs.map((run) => run.text), ['Record ', '最高分', ' 123']);
    // Per-run sum equals shaping each run in its selected font.
    let expect = 0;
    let prev = null;
    for (const g of glyphs) {
      const fam = g.fontId.startsWith('Segoe') ? 'Segoe UI' : 'Microsoft YaHei';
      expect += shaper.getAdvance(fam, g.codePoint);
      if (prev && prev.fontId === g.fontId) expect += shaper.getKern(fam, prev.codePoint, g.codePoint);
      prev = g;
    }
    assert.ok(Math.abs(expect - r.lines[0].width) < 1e-4, `width ${r.lines[0].width} vs ${expect}`);
    // CJK advances come from YaHei (16px full-em) not Segoe .notdef (~10.3px).
    const cjkGlyph = glyphs.find((g) => g.codePoint === 0x6700);
    assert.equal(cjkGlyph.advancePx, shaper.getAdvance('Microsoft YaHei', 0x6700));
    assert.notEqual(cjkGlyph.advancePx, shaper.getAdvance('Segoe UI', 0x6700));
    // Grapheme-safe segmentText.
    const seg = provider.segmentText('a\u0301最', { family: 'Segoe UI', sizePx: 16 });
    assert.deepEqual(seg.map((s) => s.text), ['a\u0301', '最']);
    const zwj = provider.segmentText('👩‍💻a', { family: 'Segoe UI', sizePx: 16 });
    assert.equal(zwj.map((s) => s.text).join(''), '👩‍💻a');
    // The ZWJ cluster stays in one run (never split mid-sequence); it may
    // share the following Latin run when both resolve to the same face.
    assert.ok(zwj[0].text.startsWith('👩‍💻'), `ZWJ cluster intact, got ${zwj[0].text}`);
    // Unknown code points never throw: .notdef advance + covered=false.
    const res = provider.resolveForCodePoint({ family: 'Segoe UI', sizePx: 16 }, 0x10ffff);
    assert.equal(res.covered, false);
    assert.equal(typeof provider.getAdvance({ family: 'Segoe UI', sizePx: 16 }, 0x10ffff), 'number');
  } finally {
    shaper.dispose();
  }
});

test('M913 real fonts (skipped without Windows fonts): chain option and mustCover', { skip: !hasRealFonts }, () => {
  const faces = realFaces();
  const stack = createFontStack({ faces });
  const shaper = createFontShaper({ wasmBytes: wasmBytes() });
  try {
    shaper.openFace(faces[0].bytes, { family: 'Segoe UI', fontSizePx: 16, weight: 400, faceIndex: 0 });
    shaper.openFace(faces[1].bytes, { family: 'Microsoft YaHei', fontSizePx: 16, weight: 400, faceIndex: 0 });
    const byFace = new Map(faces.map((f) => [f.family, f]));
    const coverage = {
      hasCodePoint(face, cp) {
        const f = byFace.get(face.family);
        return f ? stack.hasCodePoint(f, cp) : false;
      },
    };
    // chainFamilies appends YaHei after a Latin-only request face.
    const chained = shaper.toFallbackMetricsProvider({ coverage, chainFamilies: ['Microsoft YaHei'] });
    assert.equal(
      chained.resolveForCodePoint({ family: 'Segoe UI', sizePx: 16 }, 0x6700).fontId,
      'Microsoft YaHei|400|normal|0',
    );
    // mustCover rejects uncovered code points with FACE_NOT_FOUND.
    const strict = shaper.toFallbackMetricsProvider({
      mustCover: true,
      coverage: { hasCodePoint: () => false },
    });
    assert.throws(
      () => strict.getAdvance({ family: 'Segoe UI', sizePx: 16 }, 0x6700),
      (err) => err.code === 'FACE_NOT_FOUND',
    );
    // Validation errors carry stable codes.
    assert.throws(() => shaper.toFallbackMetricsProvider({}), (err) => err.code === 'INVALID_COVERAGE');
    assert.throws(
      () => shaper.toFallbackMetricsProvider({ coverage: {}, chainFamilies: ['X'] }),
      (err) => err.code === 'INVALID_COVERAGE',
    );
    assert.throws(
      () => shaper.toFallbackMetricsProvider({ coverage, chainFamilies: 42 }),
      (err) => err.code === 'INVALID_FALLBACK_OPTIONS',
    );
    assert.throws(
      () => shaper.toFallbackMetricsProvider({ coverage, chainFamilies: [''] }),
      (err) => err.code === 'INVALID_FALLBACK_OPTIONS',
    );
  } finally {
    shaper.dispose();
  }
});
