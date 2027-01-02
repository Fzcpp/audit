import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  normalizeRequestedFontStyle,
  parseFontShorthand,
} from '../../src/air-assembly/font-engine.mjs';
import { buildTestTtf } from './helpers.mjs';

const LATIN_BYTES = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });
const CJK_BYTES = buildTestTtf({ codePoints: [0x4e2d, 0x70b9], advances: [1000, 1000] });
const LATIN_A = 65;
const CJK_DIAN = 0x70b9;

// Stub shaper whose advance encodes the face it was asked to measure, so the
// weight/style a request resolved to is visible without the real wasm. The
// advance also carries a numeric width prefix so text layout can measure.
function stubShaper() {
  return {
    openFace() {
      return {};
    },
    getAdvance(face) {
      return 10;
    },
    getKern() {
      return 0;
    },
    getMetrics(face) {
      const sizePx = face && Number.isFinite(face.sizePx) && face.sizePx > 0 ? face.sizePx : 16;
      return { unitsPerEm: 1000, ascent: sizePx * 0.8, descent: sizePx * 0.2, lineGap: 0 };
    },
  };
}

function createGameEngine() {
  return createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'Bahnschrift', bytes: LATIN_BYTES, weight: 400, style: 'normal' },
      { family: 'Bahnschrift', bytes: LATIN_BYTES, weight: 700, style: 'normal' },
      { family: 'Bahnschrift', bytes: LATIN_BYTES, weight: 900, style: 'normal' },
      { family: 'Arial Black', bytes: LATIN_BYTES, weight: 400, style: 'normal' },
      { family: 'Cascadia Code', bytes: LATIN_BYTES, weight: 400, style: 'normal' },
      { family: 'Consolas', bytes: LATIN_BYTES, weight: 400, style: 'normal' },
      { family: 'Segoe UI', bytes: LATIN_BYTES, weight: 400, style: 'normal' },
      { family: 'Segoe UI', bytes: LATIN_BYTES, weight: 600, style: 'normal' },
      { family: 'Segoe UI', bytes: LATIN_BYTES, weight: 700, style: 'normal' },
      { family: 'Microsoft YaHei', bytes: CJK_BYTES, weight: 400, style: 'normal' },
      { family: 'Microsoft YaHei', bytes: CJK_BYTES, weight: 700, style: 'normal' },
    ],
    fontFamilies: [
      'Bahnschrift',
      'Arial Black',
      'Cascadia Code',
      'Consolas',
      'Segoe UI',
      'Microsoft YaHei',
    ],
  });
}

test('M1005 parseFontShorthand parses the game canvas strings verbatim', () => {
  assert.deepEqual(parseFontShorthand('900 48px Bahnschrift, Arial Black, Microsoft YaHei, sans-serif', 16), {
    style: null,
    weight: 900,
    sizePx: 48,
    lineHeightPx: null,
    familyCss: 'Bahnschrift, Arial Black, Microsoft YaHei, sans-serif',
  });
  assert.deepEqual(parseFontShorthand('700 12px Cascadia Code, Consolas, monospace', 16), {
    style: null,
    weight: 700,
    sizePx: 12,
    lineHeightPx: null,
    familyCss: 'Cascadia Code, Consolas, monospace',
  });
  const italic = parseFontShorthand('italic 600 14px/1.4 "Segoe UI", sans-serif', 16);
  assert.equal(italic.style, 'italic');
  assert.equal(italic.weight, 600);
  assert.equal(italic.sizePx, 14);
  assert.ok(Math.abs(italic.lineHeightPx - 19.6) < 1e-9, '1.4 line-height resolves against the 14px size');
  assert.equal(italic.familyCss, '"Segoe UI", sans-serif');

  assert.equal(parseFontShorthand('Segoe UI', 16), null, 'a bare family list is not a shorthand');
  assert.equal(parseFontShorthand('900 Bahnschrift', 16), null, 'weight without a size is not a shorthand');
  assert.equal(parseFontShorthand('', 16), null);
  assert.equal(parseFontShorthand(42, 16), null);
});

test('M1005 font field shorthand reaches the descriptor (900 Bahnschrift game string)', () => {
  const d = fontDescriptorFromStyle(
    { font: '900 48px Bahnschrift, Arial Black, Microsoft YaHei, sans-serif' },
    'font',
    16,
  );
  assert.equal(d.family, 'Bahnschrift');
  assert.deepEqual(d.familyList, ['Bahnschrift', 'Arial Black', 'Microsoft YaHei', 'sans-serif']);
  assert.equal(d.weight, 900);
  assert.equal(d.sizePx, 48);
  assert.equal(d.style, 'normal');
  assert.equal(d.lineHeightPx, null);
});

test('M1005 unquoted multi-word families stay whole and quoted commas survive', () => {
  const d = fontDescriptorFromStyle(
    { font: '700 12px Cascadia Code, Consolas, monospace' },
    'font',
    16,
  );
  assert.deepEqual(d.familyList, ['Cascadia Code', 'Consolas', 'monospace']);
  assert.equal(d.family, 'Cascadia Code');

  const quoted = fontDescriptorFromStyle({ font: '16px "Foo, Bar", serif' }, 'font', 16);
  assert.deepEqual(quoted.familyList, ['Foo, Bar', 'serif'], 'the quoted comma is part of the family name');
  assert.equal(quoted.familyCss, '"Foo, Bar", serif');

  // The same shorthand arriving through a plain family field (a game that
  // stores ctx.font in `family`) must not swallow the size into the name.
  const viaFamily = fontDescriptorFromStyle(
    { family: '900 48px Bahnschrift, Arial Black, Microsoft YaHei, sans-serif' },
    'font',
    16,
  );
  assert.equal(viaFamily.family, 'Bahnschrift');
  assert.equal(viaFamily.weight, 900);
  assert.equal(viaFamily.sizePx, 48);
});

test('M1005 size/line-height forms never leave a fragment stuck to the family', () => {
  const a = fontDescriptorFromStyle({ font: '14px/1.4 "Segoe UI", sans-serif' }, 'font', 16);
  assert.equal(a.family, 'Segoe UI');
  assert.equal(a.sizePx, 14);
  assert.ok(Math.abs(a.lineHeightPx - 19.6) < 1e-9);

  const b = fontDescriptorFromStyle({ font: '12px/16px Arial' }, 'font', 16);
  assert.equal(b.family, 'Arial');
  assert.equal(b.sizePx, 12);
  assert.equal(b.lineHeightPx, 16);

  const c = fontDescriptorFromStyle({ font: '12px/1.2 Arial' }, 'font', 16);
  assert.equal(c.family, 'Arial');
  assert.ok(Math.abs(c.lineHeightPx - 14.4) < 1e-9);

  // fontSize carrying the slash form (no `font` field) parses the same way.
  const d = fontDescriptorFromStyle({ fontSize: '14px/1.4', fontFamily: 'Segoe UI' }, 'font', 16);
  assert.equal(d.family, 'Segoe UI');
  assert.equal(d.sizePx, 14);
  assert.ok(Math.abs(d.lineHeightPx - 19.6) < 1e-9);

  // An explicit sizePx still wins over the shorthand size, while the
  // shorthand line-height (resolved against its own size) is kept.
  const e = fontDescriptorFromStyle(
    { font: '16px/1.5 "Segoe UI", sans-serif', sizePx: 22 },
    'font',
    16,
  );
  assert.equal(e.sizePx, 22);
  assert.equal(e.lineHeightPx, 24);
});

test('M1005 weight/style keywords normalize (bold, oblique angle, garbage style)', () => {
  assert.equal(fontDescriptorFromStyle({ font: 'bold 16px Arial' }, 'f', 16).weight, 700);
  assert.equal(fontDescriptorFromStyle({ font: 'normal 16px Arial' }, 'f', 16).weight, 400);
  assert.equal(
    fontDescriptorFromStyle({ font: 'oblique 10deg 16px Arial' }, 'f', 16).style,
    'oblique 10deg',
  );
  assert.equal(
    fontDescriptorFromStyle({ fontStyle: 'oblique 10deg', fontFamily: 'Segoe UI', fontSize: 14 }, 'f', 16).style,
    'oblique 10deg',
  );
  assert.equal(normalizeRequestedFontStyle('ITALIC'), 'italic');
  assert.equal(normalizeRequestedFontStyle('slanted'), 'normal', 'unknown styles degrade to normal, never throw');

  // Explicit descriptor fields beat shorthand keywords.
  const explicit = fontDescriptorFromStyle(
    { font: 'italic 600 14px "Segoe UI", sans-serif', weight: 400, style: 'normal' },
    'f',
    16,
  );
  assert.equal(explicit.weight, 400);
  assert.equal(explicit.style, 'normal');
});

test('M1005 shorthand selection: 900 picks the 900 Bahnschrift face', () => {
  const engine = createGameEngine();
  try {
    const styleObj = { font: '900 48px Bahnschrift, Arial Black, Microsoft YaHei, sans-serif' };
    assert.deepEqual(engine.resolveFaceSpec(styleObj), {
      family: 'Bahnschrift',
      weight: 900,
      style: 'normal',
      sizePx: 48,
    });
    assert.equal(
      engine.metricsProvider.getAdvanceForCodePoint(styleObj, LATIN_A).fontId,
      'Bahnschrift|900|normal|0',
    );
    const raster = engine.resolveRasterFont(styleObj, LATIN_A);
    assert.equal(raster.family, 'Bahnschrift');
    assert.equal(raster.weight, 900);
  } finally {
    engine.dispose();
  }
});

test('M1005 CSS Fonts weight buckets: 500 band, >500 ascending, <400 descending', () => {
  const engine = createGameEngine();
  try {
    const pick = (weight, family = 'Segoe UI') => engine.resolveFaceSpec(
      { family, weight, style: 'normal', sizePx: 14 },
    ).weight;
    // Segoe UI faces present: 400, 600, 700.
    assert.equal(pick(400), 400);
    assert.equal(pick(450), 400, '[400,500] empty above target descends below before jumping above 500');
    assert.equal(pick(500), 400, '500 falls back below target when nothing sits in [500,500]');
    assert.equal(pick(600), 600);
    assert.equal(pick(700), 700);
    assert.equal(pick(900), 700, '>500 with nothing above descends to the heaviest face');
    assert.equal(pick(300), 400, '<400 with nothing below ascends to the lightest face');
    assert.equal(pick(100), 400);

    // Bahnschrift faces present: 400, 700, 900.
    assert.equal(pick(800, 'Bahnschrift'), 900, '800 ascends to 900 before descending to 700');
    assert.equal(pick(500, 'Bahnschrift'), 400);
  } finally {
    engine.dispose();
  }
});

test('M1005 weight 700 with only a 400 face present falls back to that 400 face', () => {
  const engine = createGameEngine();
  try {
    const spec = engine.resolveFaceSpec({ family: 'Cascadia Code', weight: 700, style: 'normal', sizePx: 12 });
    assert.equal(spec.family, 'Cascadia Code');
    assert.equal(spec.weight, 400);
    assert.equal(
      engine.metricsProvider.getAdvanceForCodePoint({ family: 'Cascadia Code', weight: 700, sizePx: 12 }, LATIN_A).fontId,
      'Cascadia Code|400|normal|0',
    );
    // Arial Black ships a single (400) face in the manifest: a 900 request
    // must still land on Arial Black, not skip to the next family.
    const black = engine.resolveFaceSpec({ family: 'Arial Black', weight: 900, style: 'normal', sizePx: 48 });
    assert.equal(black.family, 'Arial Black');
    assert.equal(black.weight, 400);
  } finally {
    engine.dispose();
  }
});

test('M1005 italic request without an italic face stays in-family with synthetic slant', () => {
  const engine = createGameEngine();
  try {
    const italicSegoe = { font: 'italic 600 14px/1.4 "Segoe UI", sans-serif' };
    const spec = engine.resolveFaceSpec(italicSegoe);
    assert.equal(spec.family, 'Segoe UI', 'italic falls back to the same family, not the next fallback');
    assert.equal(spec.weight, 600);
    assert.equal(spec.style, 'normal', 'the matched face is the upright face');
    assert.equal(spec.syntheticSlant, true, 'the raster/metrics path knows a slant must be synthesized');
    assert.equal(
      engine.metricsProvider.getAdvanceForCodePoint(italicSegoe, LATIN_A).fontId,
      'Segoe UI|600|normal|0',
    );

    const raster = engine.resolveRasterFont(italicSegoe, LATIN_A);
    assert.equal(raster.family, 'Segoe UI');
    assert.equal(raster.style, 'normal');
    assert.equal(raster.syntheticSlant, true);

    // Oblique behaves the same way; a normal request never needs slant.
    const oblique = engine.resolveRasterFont({ family: 'Segoe UI', weight: 400, style: 'oblique', sizePx: 14 }, LATIN_A);
    assert.equal(oblique.family, 'Segoe UI');
    assert.equal(oblique.syntheticSlant, true);
    const normal = engine.resolveRasterFont({ family: 'Segoe UI', weight: 400, style: 'normal', sizePx: 14 }, LATIN_A);
    assert.equal(normal.syntheticSlant, undefined);
  } finally {
    engine.dispose();
  }
});

test('M1005 CJK code points route per character to the YaHei face (M913/M979 contract)', () => {
  const engine = createGameEngine();
  try {
    const styleObj = { font: '900 48px Bahnschrift, Arial Black, Microsoft YaHei, sans-serif' };
    assert.equal(
      engine.metricsProvider.getAdvanceForCodePoint(styleObj, LATIN_A).fontId,
      'Bahnschrift|900|normal|0',
      'Latin stays on the heavy primary face',
    );
    assert.equal(
      engine.resolveRasterFont(styleObj, CJK_DIAN).family,
      'Microsoft YaHei',
      'the CJK hint glyph routes to the CJK fallback face',
    );
    const forCp = engine.metricsProvider.getAdvanceForCodePoint(styleObj, CJK_DIAN);
    assert.equal(forCp.face, 'Microsoft YaHei');
    assert.equal(forCp.covered, true);
    assert.equal(
      engine.metricsProvider.getAdvanceForCodePoint(styleObj, CJK_DIAN).fontId,
      'Microsoft YaHei|700|normal|0',
      'the 900 request matches the heaviest YaHei face for CJK code points',
    );
  } finally {
    engine.dispose();
  }
});

test('M1005 layout/measure honor the shorthand (family chain + line-height)', () => {
  const engine = createGameEngine();
  try {
    const laid = engine.layoutText({
      text: 'AV',
      font: { font: 'italic 600 14px/1.4 "Segoe UI", sans-serif' },
    });
    assert.ok(Array.isArray(laid.lines) && laid.lines.length > 0);
    assert.deepEqual(
      laid.lines[0].glyphs.map((g) => g.fontId),
      ['Segoe UI|600|normal|0', 'Segoe UI|600|normal|0'],
    );
    assert.ok(Math.abs(laid.lines[0].height - 19.6) < 1e-9, 'shorthand line-height drives the line box');

    const measured = engine.measureText('AV', { font: '700 12px Cascadia Code, Consolas, monospace' });
    assert.ok(measured.width > 0);
    // M273: the 1.2em heuristic is deleted; without shorthand line-height the
    // line box comes from the metrics provider (12px * 0.8 ascent + 12px * 0.2 descent).
    assert.ok(Math.abs(measured.height - 12) < 1e-9, 'no shorthand line-height uses provider metrics (12px), not 1.2em');
  } finally {
    engine.dispose();
  }
});

test('M1005 invalid shorthand text degrades to defaults without throwing', () => {
  for (const bad of [
    { font: '' },
    { font: '   ' },
    { font: '48px' },
    { font: '900 Bahnschrift' },
    { font: 42 },
    { font: null },
  ]) {
    let d;
    assert.doesNotThrow(() => { d = fontDescriptorFromStyle(bad, 'fallback', 16); });
    assert.equal(d.weight, 400);
    assert.equal(d.style, 'normal');
  }
  const cause = new Error('hostile font getter');
  const hostile = {};
  Object.defineProperty(hostile, 'font', { get() { throw cause; } });
  assert.throws(
    () => fontDescriptorFromStyle(hostile, 'fallback', 16),
    (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && err.cause === cause,
  );
  assert.doesNotThrow(
    () => fontDescriptorFromStyle({ fontFamily: 'Arial, "unclosed' }, 'fallback', 16),
    'CSS Syntax: unclosed string at EOF auto-closes legally',
  );
  assert.throws(
    () => fontDescriptorFromStyle({ fontFamily: 'Arial, "bad\nstring"' }, 'fallback', 16),
    (err) => err && err.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE',
  );
});
